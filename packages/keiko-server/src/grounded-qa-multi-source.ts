import { withGitHubPodReadRule } from "./github/chatSourceNotice.js";
import { withToolResultsAsSource } from "./chat-tool-turn-ending.js";
import { folderDeliveryObserver } from "./chat-source-delivery.js";
import { deploymentContentPolicy, currentContentRedactor } from "./content-redactor.js";
import { withMarkdownSkillAdmission } from "./markdown-skill-admission.js";
import {
  markdownSkillPromptUsage,
  withMarkdownSkillInstructions,
} from "./markdown-skill-prompt.js";
import { assistantReferenceExcerptIds } from "./grounded-assistant-referents.js";
import {
  withSentEvidenceInventory,
  withSentSelectionDiagnostics,
} from "./grounded-answer-evidence.js";
import {
  caughtGroundedPackValidation,
  inspectGroundedPack,
  recordGroundedPackValidation,
  GROUNDED_PACK_VALIDATION_MESSAGE,
  type GroundedPackValidationFailure,
} from "./grounded-pack-validation.js";
// Epic #532 — multi-source (1+N) grounded retrieval merge. A chat may connect N folders/files at
// once; asking one question must search EVERY connected source and return ONE merged answer with
// per-source attribution. This module owns the new branch only. The single-source path
// (`grounded-qa.ts`) is deliberately untouched so its wire output stays byte-identical (AC5).
//
// The path is split out of `grounded-qa.ts` to keep both files under the 400-LOC bound; it imports
// the shared formatters/projection/persistence helpers (now exported) so the two paths build their
// gateway messages, citations, and evidence from the exact same primitives.

import { mapWithConcurrency } from "./bounded-concurrency.js";
import {
  reconcileAndLogInlineCitations,
  type CitationReconciliationMetadata,
} from "./grounded-citation-log.js";
import { basename } from "node:path";
import { createHash } from "node:crypto";
import {
  CancelledError,
  ContextOverflowError,
  CallerAttemptAdmissionError,
  resolveCostClass,
  type ChatMessage as GatewayChatMessage,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { persistConnectedContextEvidence } from "@oscharko-dev/keiko-evidence";
import type { ContextBudgetPressure, ContextLaneId } from "@oscharko-dev/keiko-contracts";
import { CONTEXT_LANE_IDS } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";

import {
  connectedContextOmittedCount,
  CANDIDATE_OMISSION_REASONS,
  DEFAULT_EXPLORATION_BUDGET,
  type CandidateOmissionReason,
  type ConnectedContextPack,
  type ExplorationBudget,
  type RetrievalQuery,
  type SelectedScope,
} from "@oscharko-dev/keiko-contracts/connected-context";
import {
  buildGroundedAnswerContextPackSummary,
  chatConnectedScopeFingerprintInput,
  type ChatConnectedScope,
  type GroundedAnswer,
  type GroundedInsufficiencyDeclaration,
  type GroundedAnswerContextSummary,
  type GroundedAnswerContextPackSummary,
  type GroundedEvidenceCitation,
  type GroundedUncertainty,
  type CitationRepairDisposition,
} from "@oscharko-dev/keiko-contracts/bff-wire";

import type { RouteResult } from "./routes.js";
import type { Redactor, UiHandlerDeps } from "./deps.js";
import {
  currentContextProfileForModel,
  currentRedactionSecrets,
  currentOwnAssessmentPolicy,
} from "./deps.js";
import type { OwnAssessmentPolicy } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import { normalizeGroundedAnswerAssessment } from "./grounded-answer-assessment.js";
import { withAdoptedContextWindowRetry } from "./gateway-context-window.js";
import { fitGroundedHistory } from "./grounded-history-fit.js";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import type { Chat, ChatMessage } from "./store/index.js";
import {
  ClarificationNeededError,
  clarificationUserMessage,
  retrieveConnectedContextPack,
  type OrchestratorInput,
  type GroundedAnswerOptions,
  type GroundedAnswerer,
  type RetrievalOnlyOutput,
  logGroundedAnswerForPack,
} from "./grounded-orchestrator.js";
import { microIndexForGroundedScope } from "./grounded-context-index.js";
import { configuredGroundedSemanticRequest } from "./grounded-semantic-request.js";
import { createSemanticRefreshDocumentBudget } from "./grounded-repo-semantic-search.js";
import { createEntailmentStage } from "./grounded-entailment-stage.js";
import type { EntailmentStageFactory } from "./grounded-qa-hybrid.js";
import { groundedSystemPrompt, sentGroundedFileCount } from "./grounded-prompt.js";
import { evidenceRetentionObserver } from "./evidence-retention-log.js";
import { assertUsableAssistantContent } from "./assistant-response.js";
import { splitExplorationBudgets } from "./grounded-multi-source-budget.js";
import {
  createGroundedSynthesisCallBudget,
  normalizeGroundedAnswerPayload,
  type GroundedAnswerPayload,
  type GroundedAnswerResult,
  type GroundedSynthesisCallBudget,
  type GroundedSynthesisAttemptOptions,
} from "./grounded-answer.js";
import {
  callPluralGroundedSynthesis,
  pluralSynthesisMetadata,
  withPluralSynthesisUsage,
  capturePluralSynthesisCounts,
} from "./grounded-plural-synthesis.js";
import {
  connectedSearchNoEvidenceAnswer,
  assessmentAwareUncertainty,
  groundedAnswerEvidenceFields,
  buildInsufficiencyScopeIndex,
  declaredInsufficiencyPaths,
  validateGroundedAnswerEvidence,
  buildPackCitationIndex,
  citationSourceIdForIndex,
  incompleteAnswerMarker,
  missingCitationMarkerFor,
  packsHaveUsableEvidence,
  noEvidenceMarker,
  unsupportedCitationMarker,
} from "./grounded-faithfulness.js";
import {
  buildAnswerCitations,
  buildSourcedAnswerCitations,
} from "./grounded-citation-projection.js";
import {
  appendGroundedAnswerEntailment,
  assertGroundedPromptOverheadFits,
  buildQuery,
  buildSelectedScopeFrom,
  clarificationRequest,
  deriveScopeIdFrom,
  ensureNotCancelled,
  evidenceLines,
  omissionReasonLines,
  groundedContextAssemblyInput,
  groundedContextSummaryInput,
  groundedEvidenceRunId,
  groundedPromptOptions,
  groundedScopeWorkspaceFs,
  type GroundedGatewayPromptOptions,
  internalError,
  mappedGatewayError,
  mappedWorkspaceError,
  modelWindowAwareBudget,
  modelInputPromptByteLimit,
  packBudgetSummary,
  promptExcerptCount,
  promptByteLength,
  registerGroundedTurn,
  redactString,
  uncertaintyLines,
  sizeExclusionLines,
  fitPromptOmissionMetadata,
  withPromptExcerptByteLimit,
  withPromptExcerptBudget,
  groundedRetrievalContinuityFields,
  type GroundedRetrievalContinuityInput,
} from "./grounded-qa.js";
import { persistGroundedExchange } from "./grounded-message-persistence.js";
import { sentPromptContext, type SentGroundedPrompt } from "./grounded-prompt-context.js";
import { logPromptWindowFit } from "./knowledge-prompt-window.js";
import { buildCitationRepairPrompt } from "./grounded-citation-repair.js";
import {
  repairGroundedAnswer,
  observeGroundedCitationBehaviour,
  type GroundedRepairContext,
  type GroundedRepairResult,
} from "./grounded-answer-repair.js";
import {
  citationBehaviourFor,
  citationBehaviourObserverFor,
} from "./grounded-citation-capability.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { logGroundedPromptSelection } from "./chat-activity.js";

export { splitExplorationBudget, splitExplorationBudgets } from "./grounded-multi-source-budget.js";

// ─── Canonical reader + label/budget helpers ──────────────────────────────────

// Canonical reader rule (Epic #532 contract): `connectedScopes` supersedes the legacy single
// `connectedScope`. Readers must NOT mix the two — the list, when present, is authoritative.
export function buildConnectedScopes(chat: Chat): readonly ChatConnectedScope[] {
  return chat.connectedScopes ?? (chat.connectedScope ? [chat.connectedScope] : []);
}

function rawSourceLabel(cs: ChatConnectedScope): string {
  return cs.root === undefined ? "project" : basename(cs.root);
}

function labelDisambiguator(cs: ChatConnectedScope): string {
  const hash = createHash("sha256")
    .update(cs.root ?? "")
    .digest("hex");
  return `~${hash.slice(0, 6)}`;
}

// Human-readable per-source labels, stable in scopes order. Label = basename(root) or "project"
// when root is undefined. Duplicate labels are disambiguated by appending a short hash of the full
// root so two sources that share a basename remain distinguishable in citations.
export function sourceLabels(scopes: readonly ChatConnectedScope[]): readonly string[] {
  const counts = new Map<string, number>();
  for (const cs of scopes) {
    const raw = rawSourceLabel(cs);
    counts.set(raw, (counts.get(raw) ?? 0) + 1);
  }
  return scopes.map((cs) => {
    const raw = rawSourceLabel(cs);
    return (counts.get(raw) ?? 0) > 1 ? `${raw}${labelDisambiguator(cs)}` : raw;
  });
}

// ─── Merged context-pack summary ──────────────────────────────────────────────

function zeroOmittedCounts(): Record<CandidateOmissionReason, number> {
  const counts = {} as Record<CandidateOmissionReason, number>;
  for (const reason of CANDIDATE_OMISSION_REASONS) counts[reason] = 0;
  return counts;
}

function sumUsage(
  summaries: readonly GroundedAnswerContextPackSummary[],
): GroundedAnswerContextPackSummary["usage"] {
  return summaries.reduce<GroundedAnswerContextPackSummary["usage"]>(
    (acc, s) => ({
      searchCalls: acc.searchCalls + s.usage.searchCalls,
      filesRead: acc.filesRead + s.usage.filesRead,
      excerptBytes: acc.excerptBytes + s.usage.excerptBytes,
      modelInputTokens: acc.modelInputTokens + s.usage.modelInputTokens,
      modelOutputTokens: acc.modelOutputTokens + s.usage.modelOutputTokens,
      elapsedMs: acc.elapsedMs + s.usage.elapsedMs,
      rerankCalls: acc.rerankCalls + s.usage.rerankCalls,
    }),
    {
      searchCalls: 0,
      filesRead: 0,
      excerptBytes: 0,
      modelInputTokens: 0,
      modelOutputTokens: 0,
      elapsedMs: 0,
      rerankCalls: 0,
    },
  );
}

function sumBudget(
  summaries: readonly GroundedAnswerContextPackSummary[],
): GroundedAnswerContextPackSummary["budget"] {
  return summaries.reduce<GroundedAnswerContextPackSummary["budget"]>(
    (acc, s) => ({
      searchCallsMax: acc.searchCallsMax + s.budget.searchCallsMax,
      filesReadMax:
        acc.filesReadMax === null || s.budget.filesReadMax === null
          ? null
          : acc.filesReadMax + s.budget.filesReadMax,
      excerptBytesMax: acc.excerptBytesMax + s.budget.excerptBytesMax,
      modelInputTokensMax: acc.modelInputTokensMax + s.budget.modelInputTokensMax,
      modelOutputTokensMax: acc.modelOutputTokensMax + s.budget.modelOutputTokensMax,
      elapsedMsMax:
        acc.elapsedMsMax === null || s.budget.elapsedMsMax === null
          ? null
          : acc.elapsedMsMax + s.budget.elapsedMsMax,
      rerankCallsMax: acc.rerankCallsMax + s.budget.rerankCallsMax,
    }),
    {
      searchCallsMax: 0,
      filesReadMax: 0,
      excerptBytesMax: 0,
      modelInputTokensMax: 0,
      modelOutputTokensMax: 0,
      elapsedMsMax: 0,
      rerankCallsMax: 0,
    },
  );
}

function mergeOmittedCounts(
  summaries: readonly GroundedAnswerContextPackSummary[],
): Record<CandidateOmissionReason, number> {
  const merged = zeroOmittedCounts();
  for (const s of summaries) {
    for (const reason of CANDIDATE_OMISSION_REASONS) {
      merged[reason] += s.omittedCounts[reason];
    }
  }
  return merged;
}

// `fileCount` is -1 (the workspace-root sentinel) if ANY source is a workspace-root scope; else it
// is the sum of the per-source file counts. `scopeId` folds every source's display fingerprint into
// one deterministic id so the merged summary is stable for a given chat-scope binding.
function mergedFileCount(summaries: readonly GroundedAnswerContextPackSummary[]): number {
  if (summaries.some((s) => s.fileCount === -1)) return -1;
  return summaries.reduce((acc, s) => acc + s.fileCount, 0);
}

const PRESSURE_RANK: Readonly<Record<ContextBudgetPressure, number>> = {
  low: 0,
  moderate: 1,
  high: 2,
  exceeded: 3,
} as const;

function isContextSummary(
  summary: GroundedAnswerContextPackSummary["contextSummary"],
): summary is GroundedAnswerContextSummary {
  return summary !== undefined;
}

function emptyLaneCounts(): Record<ContextLaneId, number> {
  const counts = {} as Record<ContextLaneId, number>;
  for (const laneId of CONTEXT_LANE_IDS) {
    counts[laneId] = 0;
  }
  return counts;
}

function worstPressure(
  current: ContextBudgetPressure,
  next: ContextBudgetPressure,
): ContextBudgetPressure {
  return PRESSURE_RANK[next] > PRESSURE_RANK[current] ? next : current;
}

function mergeContextSummaries(
  summaries: readonly GroundedAnswerContextPackSummary[],
): GroundedAnswerContextSummary | undefined {
  const contextSummaries = summaries
    .map((summary) => summary.contextSummary)
    .filter(isContextSummary);
  if (contextSummaries.length === 0) {
    return undefined;
  }
  const laneCounts = emptyLaneCounts();
  let totalEstimatedTokens = 0;
  let budgetPressure: ContextBudgetPressure = "low";
  let compactionActive = false;
  for (const summary of contextSummaries) {
    totalEstimatedTokens += summary.totalEstimatedTokens;
    budgetPressure = worstPressure(budgetPressure, summary.budgetPressure);
    compactionActive ||= summary.compactionActive;
    for (const laneId of CONTEXT_LANE_IDS) {
      laneCounts[laneId] += summary.laneCounts[laneId];
    }
  }
  return { totalEstimatedTokens, budgetPressure, laneCounts, compactionActive };
}

type CoverageSummary = NonNullable<GroundedAnswerContextPackSummary["coverage"]>;
type SummableCoverageField =
  | "filesDiscovered"
  | "filesAfterPolicy"
  | "filesScanned"
  | "filesSkipped"
  | "ignoredByDiscovery"
  | "deniedByDiscovery"
  | "unrepresentablePathsByDiscovery"
  | "depthPrunedByDiscovery"
  | "maxFilesPrunedByDiscovery"
  | "matchesReturned"
  | "elapsedMs";

function isCoverageSummary(
  coverage: GroundedAnswerContextPackSummary["coverage"],
): coverage is CoverageSummary {
  return coverage !== undefined;
}

function sumCoverage(summaries: readonly CoverageSummary[], field: SummableCoverageField): number {
  return summaries.reduce((sum, coverage) => sum + (coverage[field] ?? 0), 0);
}

function mergeCoverageLimits(summaries: readonly CoverageSummary[]): CoverageSummary["limits"] {
  return {
    maxFilesScanned: summaries.some((coverage) => coverage.limits.maxFilesScanned === null)
      ? null
      : summaries.reduce((sum, coverage) => sum + (coverage.limits.maxFilesScanned ?? 0), 0),
    maxMatchesReturned: summaries.reduce(
      (sum, coverage) => sum + coverage.limits.maxMatchesReturned,
      0,
    ),
    elapsedMsMax: summaries.some((coverage) => coverage.limits.elapsedMsMax === null)
      ? null
      : summaries.reduce((sum, coverage) => sum + (coverage.limits.elapsedMsMax ?? 0), 0),
  };
}

function mergeCoverageSummaries(
  summaries: readonly GroundedAnswerContextPackSummary[],
): CoverageSummary | undefined {
  const coverageSummaries = summaries.map((summary) => summary.coverage).filter(isCoverageSummary);
  if (coverageSummaries.length === 0) {
    return undefined;
  }
  const reasons = [...new Set(coverageSummaries.flatMap((coverage) => coverage.reasons))];
  return {
    incomplete: coverageSummaries.some((coverage) => coverage.incomplete),
    reasons,
    filesDiscovered: sumCoverage(coverageSummaries, "filesDiscovered"),
    filesAfterPolicy: sumCoverage(coverageSummaries, "filesAfterPolicy"),
    filesScanned: sumCoverage(coverageSummaries, "filesScanned"),
    filesSkipped: sumCoverage(coverageSummaries, "filesSkipped"),
    truncated: coverageSummaries.some((coverage) => coverage.truncated),
    ignoredByDiscovery: sumCoverage(coverageSummaries, "ignoredByDiscovery"),
    deniedByDiscovery: sumCoverage(coverageSummaries, "deniedByDiscovery"),
    ...(sumCoverage(coverageSummaries, "unrepresentablePathsByDiscovery") > 0
      ? {
          unrepresentablePathsByDiscovery: sumCoverage(
            coverageSummaries,
            "unrepresentablePathsByDiscovery",
          ),
        }
      : {}),
    depthPrunedByDiscovery: sumCoverage(coverageSummaries, "depthPrunedByDiscovery"),
    maxFilesPrunedByDiscovery: sumCoverage(coverageSummaries, "maxFilesPrunedByDiscovery"),
    matchesReturned: sumCoverage(coverageSummaries, "matchesReturned"),
    elapsedMs: sumCoverage(coverageSummaries, "elapsedMs"),
    limits: mergeCoverageLimits(coverageSummaries),
  };
}

function mergedSelectionConfidence(
  summaries: readonly GroundedAnswerContextPackSummary[],
): GroundedAnswerContextPackSummary["selectionConfidence"] {
  if (summaries.some((summary) => summary.selectionConfidence === "low")) return "low";
  return summaries.every((summary) => summary.selectionConfidence === "high") ? "high" : undefined;
}

export function mergeContextPackSummaries(
  summaries: readonly GroundedAnswerContextPackSummary[],
): GroundedAnswerContextPackSummary {
  const [first] = summaries;
  if (first === undefined) {
    throw new Error("mergeContextPackSummaries requires at least one summary");
  }
  // ADR-0057 D1: merge every contributing source's path-free contextSummary. The projection remains
  // structurally path-free: fixed lane-id keys, numeric counts/tokens, a pressure enum, and a boolean.
  const mergedContextSummary = mergeContextSummaries(summaries);
  const mergedCoverage = mergeCoverageSummaries(summaries);
  const selectionConfidence = mergedSelectionConfidence(summaries);
  return {
    schemaVersion: first.schemaVersion,
    scopeId: `scope-${createHash("sha256")
      .update(summaries.map((s) => s.scopeId).join("|"))
      .digest("hex")
      .slice(0, 8)}`,
    scopeKind: first.scopeKind,
    fileCount: mergedFileCount(summaries),
    queryKind: first.queryKind,
    usage: sumUsage(summaries),
    budget: sumBudget(summaries),
    citationCount: summaries.reduce((acc, s) => acc + s.citationCount, 0),
    omittedCount: summaries.reduce((acc, s) => acc + s.omittedCount, 0),
    omittedCounts: mergeOmittedCounts(summaries),
    uncertaintyCount: summaries.reduce((acc, s) => acc + s.uncertaintyCount, 0),
    elapsedMs: summaries.reduce((acc, s) => acc + s.elapsedMs, 0),
    ...(selectionConfidence === undefined ? {} : { selectionConfidence }),
    ...(mergedCoverage !== undefined ? { coverage: mergedCoverage } : {}),
    ...(mergedContextSummary !== undefined ? { contextSummary: mergedContextSummary } : {}),
  };
}

// ─── Multi-source gateway messages ────────────────────────────────────────────

export interface LabeledPack {
  readonly label: string;
  readonly pack: ConnectedContextPack;
  readonly requiredEvidenceAtomIds?: readonly string[];
}

function sourceSection(
  entry: LabeledPack,
  index: number,
  redactor: Redactor,
  omissionPathBytes?: number,
): readonly string[] {
  const { label, pack } = entry;
  return [
    `### Source ${String(index + 1)}: ${label}`,
    `- budget/usage: ${packBudgetSummary(pack)}`,
    `- omitted files: ${String(connectedContextOmittedCount(pack))}`,
    ...omissionReasonLines(pack),
    ...sizeExclusionLines(pack, redactor, omissionPathBytes),
    "",
    "Repository evidence excerpts:",
    ...evidenceLines(pack, redactor),
    "",
    "Known uncertainty from retrieval:",
    ...uncertaintyLines(pack, redactor),
    "",
  ];
}

// Same system message as the single-source path; the user message lists each source under its own
// header so the model can attribute every claim to a source label in addition to the file ref.
export function buildMultiSourceGatewayMessages(
  question: string,
  labeledPacks: readonly LabeledPack[],
  redactor: Redactor,
): readonly GatewayChatMessage[] {
  return budgetedMultiSourceGatewayMessages(question, labeledPacks, redactor).messages;
}

function buildRawMultiSourceGatewayMessages(
  question: string,
  labeledPacks: readonly LabeledPack[],
  redactor: Redactor,
  omissionPathBytes: number | undefined,
  options: GroundedGatewayPromptOptions,
): readonly GatewayChatMessage[] {
  const { ownAssessmentPolicy, protectedSkill, contentRedaction, gitHubUnavailableNotice } =
    options;
  const sections = labeledPacks.flatMap((entry, index) =>
    sourceSection(entry, index, redactor, omissionPathBytes),
  );
  const userContent = [
    ...sections,
    "",
    `Connected sources (${String(labeledPacks.length)}). For every repository claim, cite its`,
    "source ordinal and file in one marker (e.g. [source:1|src/file.ts:10-20]).",
    "",
    "User question:",
    redactString(redactor, question),
  ].join("\n");
  return [
    {
      role: "system",
      content: withGitHubPodReadRule(
        groundedSystemPrompt(ownAssessmentPolicy, "file", contentRedaction),
        gitHubUnavailableNotice,
      ),
    },
    { role: "user", content: withMarkdownSkillInstructions(userContent, protectedSkill) },
  ];
}

function withMultiSourcePromptExcerptByteLimit(
  labeledPacks: readonly LabeledPack[],
  maxExcerptBytes: number,
): readonly LabeledPack[] {
  return labeledPacks.map((entry) => ({
    ...entry,
    pack: withPromptExcerptByteLimit(entry.pack, maxExcerptBytes),
  }));
}

function bestPackScore(pack: ConnectedContextPack): number {
  let best = 0.01;
  for (const file of pack.files) {
    for (const excerpt of file.excerpts) {
      best = Math.max(best, excerpt.atom.score);
    }
  }
  return best;
}

function packExcerptCount(pack: ConnectedContextPack): number {
  return pack.files.reduce((count, file) => count + file.excerpts.length, 0);
}

function sourceBudgetBytes(totalBytes: number, index: number, weights: readonly number[]): number {
  const equalPool = totalBytes * 0.35;
  const weightedPool = totalBytes - equalPool;
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const equal = equalPool / weights.length;
  const weighted = weightSum <= 0 ? 0 : (weightedPool * (weights[index] ?? 0)) / weightSum;
  return Math.floor(equal + weighted);
}

function withMultiSourcePromptExcerptTotalBudget(
  labeledPacks: readonly LabeledPack[],
  totalExcerptBytes: number,
  preserveSelectionMetadata = false,
): readonly LabeledPack[] {
  const weights = labeledPacks.map((entry) => bestPackScore(entry.pack));
  return labeledPacks.map((entry, index) => {
    const excerptCount = packExcerptCount(entry.pack);
    const perExcerpt =
      excerptCount === 0
        ? 0
        : Math.floor(
            sourceBudgetBytes(Math.max(0, totalExcerptBytes), index, weights) / excerptCount,
          );
    const pack = entry.requiredEvidenceAtomIds?.length
      ? withPromptExcerptBudget(
          entry.pack,
          perExcerpt * excerptCount,
          undefined,
          entry.requiredEvidenceAtomIds,
        )
      : withPromptExcerptByteLimit(entry.pack, perExcerpt);
    return {
      ...entry,
      pack: preserveSelectionMetadata ? { ...entry.pack, files: pack.files } : pack,
    };
  });
}

interface FittedMultiSourcePrompt {
  readonly omissionPathBytes?: number;
  readonly messages: readonly GatewayChatMessage[];
  readonly packs: readonly LabeledPack[];
}

// The merged prompt fits the smaller of the packs' own budgets and the answering model's input
// budget, counted in bytes and with the admission token accounting, like the folder prompt
// (fitGroundedPrompt). The packs' budgets add up per source, so on their own they let three sources
// send three windows' worth of excerpts to one model (PR #3678 review).
function multiSourceInputTokens(
  labeledPacks: readonly LabeledPack[],
  options: GroundedGatewayPromptOptions,
): number {
  const packTokens = labeledPacks.reduce(
    (sum, entry) =>
      sum + Math.max(0, entry.pack.budget.modelInputTokensMax - entry.pack.usage.modelInputTokens),
    0,
  );
  return Math.min(
    packTokens,
    options.modelInputTokensMax ?? packTokens,
    options.callerInputTokensMax ?? packTokens,
  );
}

function multiSourcePromptFit(
  labeledPacks: readonly LabeledPack[],
  options: GroundedGatewayPromptOptions,
): { readonly limit: number; readonly fits: (m: readonly GatewayChatMessage[]) => boolean } {
  const tokensMax = multiSourceInputTokens(labeledPacks, options);
  const limit = modelInputPromptByteLimit(tokensMax);
  return {
    limit,
    fits: (messages) =>
      promptByteLength(messages) <= limit &&
      countGatewayPromptTokens({ messages }, options.tokenAccounting) <= tokensMax,
  };
}

function multiSourcePromptRenderer(
  question: string,
  redactor: Redactor,
  options: GroundedGatewayPromptOptions,
): (packs: readonly LabeledPack[], pathBytes?: number) => readonly GatewayChatMessage[] {
  return (packs, bytes) =>
    buildRawMultiSourceGatewayMessages(question, packs, redactor, bytes, options);
}

function budgetedMultiSourceGatewayMessages(
  question: string,
  labeledPacks: readonly LabeledPack[],
  redactor: Redactor,
  options: GroundedGatewayPromptOptions = {},
): FittedMultiSourcePrompt {
  const { limit, fits } = multiSourcePromptFit(labeledPacks, options);
  const render = multiSourcePromptRenderer(question, redactor, options);
  const fullMessages = render(labeledPacks);
  if (fits(fullMessages)) return { messages: fullMessages, packs: labeledPacks };
  const metadataFit = fitPromptOmissionMetadata(
    (bytes) => render(labeledPacks, bytes),
    fits,
    limit,
  );
  if (metadataFit !== undefined) return { ...metadataFit, packs: labeledPacks };
  // Dropping a subject adds uncertainty text. Find the source window with stable metadata,
  // then admit only its truthful form; the empty prompt is not an absolute lower cost bound.
  const optimistic = fitMultiSourceExcerptWindow(labeledPacks, render, fits, limit, options, true);
  const packs = withMultiSourcePromptExcerptTotalBudget(labeledPacks, optimistic.totalExcerptBytes);
  const messages = render(packs, 0);
  if (fits(messages)) return { messages, packs, omissionPathBytes: 0 };
  return fitMultiSourceExcerptWindow(labeledPacks, render, fits, limit, options, false);
}

function fitMultiSourceExcerptWindow(
  labeledPacks: readonly LabeledPack[],
  render: ReturnType<typeof multiSourcePromptRenderer>,
  fits: (messages: readonly GatewayChatMessage[]) => boolean,
  limit: number,
  options: GroundedGatewayPromptOptions,
  preserveSelectionMetadata: boolean,
): FittedMultiSourcePrompt & { readonly totalExcerptBytes: number } {
  const trim = (bytes: number): readonly LabeledPack[] =>
    withMultiSourcePromptExcerptTotalBudget(labeledPacks, bytes, preserveSelectionMetadata);
  const emptyPacks = trim(0);
  const overhead = render(emptyPacks, 0);
  const overheadBytes = promptByteLength(overhead);
  const aggregateLimit = multiSourceInputTokens(labeledPacks, {
    ...options,
    callerInputTokensMax: undefined,
  });
  const callerLimit = options.callerInputTokensMax;
  assertGroundedPromptOverheadFits(
    {
      bytes: overheadBytes,
      tokens: countGatewayPromptTokens({ messages: overhead }, options.tokenAccounting),
    },
    callerLimit === undefined ? aggregateLimit : (options.modelInputTokensMax ?? aggregateLimit),
    callerLimit === undefined ? undefined : Math.min(aggregateLimit, callerLimit),
  );
  let low = 1;
  let high = Math.max(0, limit - overheadBytes);
  let best = { messages: overhead, packs: emptyPacks, omissionPathBytes: 0, totalExcerptBytes: 0 };
  while (low <= high) {
    const totalExcerptBytes = Math.floor((low + high) / 2);
    const packs = trim(totalExcerptBytes);
    const messages = render(packs, 0);
    if (fits(messages)) {
      best = { messages, packs, omissionPathBytes: 0, totalExcerptBytes };
      low = totalExcerptBytes + 1;
    } else high = totalExcerptBytes - 1;
  }
  return best;
}

// The fit decision on the existing `search.prompt.window-fitted` port, like the Knowledge Pod and
// hybrid prompts (PR #3678 review): a trim records the excerpts kept and the prompt sent, a refusal
// the smallest prompt refused, both on the request's correlation.
function loggedMultiSourceFit(
  question: string,
  labeledPacks: readonly LabeledPack[],
  redactor: Redactor,
  options: GroundedGatewayPromptOptions,
  correlationId: string | undefined,
): FittedMultiSourcePrompt {
  const referenceCount = promptExcerptCount(labeledPacks.map((entry) => entry.pack));
  const inputBudget = multiSourceInputTokens(labeledPacks, options);
  const tokens = (messages: readonly GatewayChatMessage[]): number =>
    countGatewayPromptTokens({ messages }, options.tokenAccounting);
  let fitted: FittedMultiSourcePrompt;
  try {
    fitted = budgetedMultiSourceGatewayMessages(question, labeledPacks, redactor, options);
  } catch (error) {
    if (error instanceof ContextOverflowError || error instanceof CallerAttemptAdmissionError) {
      const empty = withMultiSourcePromptExcerptByteLimit(labeledPacks, 0);
      const promptTokens = tokens(
        buildRawMultiSourceGatewayMessages(question, empty, redactor, 0, options),
      );
      const fit = { referenceCount, sentReferenceCount: 0, promptTokens, inputBudget };
      logPromptWindowFit({ state: "refused", ...fit }, correlationId);
    }
    throw error;
  }
  if (fitted.packs !== labeledPacks || fitted.omissionPathBytes !== undefined) {
    const sentReferenceCount = promptExcerptCount(fitted.packs.map((entry) => entry.pack));
    const fit = { referenceCount, sentReferenceCount, promptTokens: tokens(fitted.messages) };
    const state = fitted.packs === labeledPacks ? "metadata-trimmed" : "trimmed";
    logPromptWindowFit({ state, ...fit, inputBudget }, correlationId);
  }
  return fitted;
}

/**
 * The merged multi-source prompt exactly as it is sent, with the same prompt rendered without
 * excerpts, so the context meter can count the share the sources took.
 */
export function fittedMultiSourcePrompt(
  question: string,
  labeledPacks: readonly LabeledPack[],
  redactor: Redactor,
  options: GroundedGatewayPromptOptions = {},
  correlationId?: string,
): SentGroundedPrompt & { readonly packs: readonly LabeledPack[] } {
  const fitted = loggedMultiSourceFit(question, labeledPacks, redactor, options, correlationId);
  const budget = multiSourceInputTokens(labeledPacks, options);
  const expanded = fitGroundedHistory(
    options.historyPlan,
    {
      effectiveInputBudget: budget,
      tokenAccounting: options.tokenAccounting,
      byteOverage: (messages) => promptByteLength(messages) - modelInputPromptByteLimit(budget),
    },
    { question, messages: fitted.messages },
    (value) => ({
      question: value,
      messages: buildRawMultiSourceGatewayMessages(
        value,
        fitted.packs,
        redactor,
        fitted.omissionPathBytes,
        options,
      ),
    }),
  );
  return {
    packs: fitted.packs,
    messages: expanded.messages,
    protectedSkill:
      options.protectedSkill === undefined
        ? undefined
        : markdownSkillPromptUsage(options.protectedSkill, {
            tokenAccounting: options.tokenAccounting,
            maxInputTokens: multiSourceInputTokens(labeledPacks, options),
          }),
    withoutSources: buildRawMultiSourceGatewayMessages(
      expanded.question,
      fitted.packs.map((entry) => ({ ...entry, pack: { ...entry.pack, files: [] } })),
      redactor,
      -1,
      options,
    ),
    sentReferenceCount: promptExcerptCount(fitted.packs.map((entry) => entry.pack)),
    availableReferenceCount: promptExcerptCount(labeledPacks.map((entry) => entry.pack)),
  };
}

// ─── Per-source retrieval seam (test injection) ───────────────────────────────

export type GroundedRetriever = (
  input: OrchestratorInput,
  signal?: AbortSignal,
) => Promise<RetrievalOnlyOutput>;

// Production retriever: retrieval-only orchestrator pass with a per-scope micro-index cache. No
// modelId is needed — retrieval performs no model call.
export function defaultRetriever(
  signal: AbortSignal,
  deps?: UiHandlerDeps,
  correlationId?: string,
): GroundedRetriever {
  const refreshDocuments =
    deps === undefined ? undefined : createSemanticRefreshDocumentBudget(deps);
  return (input: OrchestratorInput, childSignal = signal): Promise<RetrievalOnlyOutput> => {
    const nowMs = Date.now;
    const semanticLease =
      deps === undefined
        ? { providerFor: undefined, close: (): void => undefined }
        : configuredGroundedSemanticRequest(deps, input.workspaceRoot, refreshDocuments);
    return retrieveConnectedContextPack(input, {
      answerer: { answer: (): Promise<string> => Promise.resolve("") },
      nowMs,
      signal: childSignal,
      declarationVerificationSignal: signal,
      ownAssessmentPolicy: deps === undefined ? undefined : currentOwnAssessmentPolicy(deps),
      contentRedaction: deps === undefined ? undefined : deploymentContentPolicy(deps),
      // A preserving read still removes the configured literals, as single-source retrieval does.
      contentSecrets:
        deps === undefined ? undefined : (): readonly string[] => currentRedactionSecrets(deps),
      microIndex: microIndexForGroundedScope(input.scope, nowMs),
      // ADR-0173 D5. A multi-folder or hybrid ask retrieves through THIS path, not through the
      // single-folder one, so without the id every git-history read failure on the plural-source
      // routes lands under UNKNOWN_CORRELATION_ID and cannot be joined to the ask that degraded.
      correlationId,
      ...(deps?.workspaceIndexForRoot === undefined
        ? {}
        : { workspaceIndexForRoot: deps.workspaceIndexForRoot }),
      diagnostics: deps?.diagnostics,
      onRetrieved: folderDeliveryObserver(deps),
      ...(semanticLease.providerFor === undefined
        ? {}
        : { repoSemanticSearchProviderFor: semanticLease.providerFor }),
    }).finally(() => {
      semanticLease.close();
    });
  };
}

// ─── Multi-source answerer seam ───────────────────────────────────────────────

export interface MultiSourceAnswerer {
  (question: string, labeledPacks: readonly LabeledPack[]): Promise<GroundedAnswerPayload>;
  readonly repair?: GroundedAnswerer["repair"];
  readonly remainingSynthesisCalls?: GroundedSynthesisCallBudget["remaining"];
  readonly pendingSynthesisUsage?: GroundedSynthesisCallBudget["pendingUsage"];
  readonly takeFailedSynthesisUsage?: GroundedSynthesisCallBudget["takeUsage"];
  readonly reservedSynthesisOutputTokens?: GroundedSynthesisCallBudget["reservedOutputTokens"];
  readonly logicalSynthesisOutputTokens?: GroundedSynthesisCallBudget["logicalOutputTokens"];
  readonly completedSynthesisCalls?: GroundedSynthesisCallBudget["completed"];
}

interface MultiSourceGatewayContext {
  readonly synthesisBudget: GroundedSynthesisCallBudget;
  readonly originalBudget: ReturnType<typeof modelWindowAwareBudget>;
  readonly startedAtMs: number;
  readonly deps: UiHandlerDeps;
  readonly model: ModelPort;
  readonly modelId: string;
  readonly signal: AbortSignal;
  readonly correlationId: string | undefined;
  readonly answerOptions: Pick<
    GroundedAnswerOptions,
    "answerOnlyContextAvailable" | "currentQuestion"
  > & { readonly userMessageId?: string };
  sent?: ReturnType<typeof fittedMultiSourcePrompt>;
}

// Like the folder answerer (createGatewayAnswerer): each attempt fits the prompt to the model's
// current input budget, and a provider overflow that states the real window re-fits and sends once
// more (withAdoptedContextWindowRetry). The prompt of the last attempt is the one reported.
export function createMultiSourceAnswerer(
  deps: UiHandlerDeps,
  model: ModelPort,
  modelId: string,
  signal: AbortSignal,
  correlationId: string | undefined,
  answerOptions: Pick<GroundedAnswerOptions, "answerOnlyContextAvailable" | "currentQuestion"> & {
    readonly userMessageId?: string;
  } = {},
): MultiSourceAnswerer {
  const ctx: MultiSourceGatewayContext = {
    synthesisBudget: createGroundedSynthesisCallBudget(),
    originalBudget: modelWindowAwareBudget(deps, modelId),
    startedAtMs: Date.now(),
    deps,
    model: withMarkdownSkillAdmission(
      model,
      deps.store.markdownSkills,
      answerOptions.userMessageId,
      deps.markdownSkillAuthority,
    ),
    modelId,
    signal,
    correlationId,
    answerOptions,
  };
  return Object.assign(
    (question: string, packs: readonly LabeledPack[]) =>
      multiSourceGatewayAnswer(ctx, question, packs),
    {
      remainingSynthesisCalls: (): number => ctx.synthesisBudget.remaining(),
      pendingSynthesisUsage: (): ReturnType<GroundedSynthesisCallBudget["pendingUsage"]> =>
        ctx.synthesisBudget.pendingUsage(),
      takeFailedSynthesisUsage: (): ReturnType<GroundedSynthesisCallBudget["takeUsage"]> =>
        ctx.synthesisBudget.takeUsage(),
      reservedSynthesisOutputTokens: (): number => ctx.synthesisBudget.reservedOutputTokens(),
      logicalSynthesisOutputTokens: (): number => ctx.synthesisBudget.logicalOutputTokens(),
      completedSynthesisCalls: (): number => ctx.synthesisBudget.completed(),
      repair: (
        question: string,
        _pack: ConnectedContextPack,
        original: string,
        options: GroundedAnswerOptions,
      ) => multiSourceGatewayRepair(ctx, question, original, options),
    },
  );
}

async function multiSourceGatewayAnswer(
  ctx: MultiSourceGatewayContext,
  question: string,
  labeledPacks: readonly LabeledPack[],
): Promise<GroundedAnswerResult> {
  const countsBefore = capturePluralSynthesisCounts(ctx.synthesisBudget);
  ensureNotCancelled(ctx.signal);
  let retainedSent: MultiSourceGatewayContext["sent"];
  const response = await withAdoptedContextWindowRetry(
    ctx.deps,
    {
      modelId: ctx.modelId,
      surface: "grounded",
      correlationId: ctx.correlationId,
      settleRetryFailure: (error, originalFailure) => {
        const settled = ctx.deps.chatToolTurn?.settleRetryFailure(
          error,
          originalFailure,
          ctx.modelId,
          ctx.signal,
        );
        if (settled !== undefined && retainedSent !== undefined) ctx.sent = retainedSent;
        return settled;
      },
    },
    (attempt) => {
      if (attempt.retrying) retainedSent = ctx.sent;
      return multiSourceGatewayAttempt(ctx, question, labeledPacks, attempt.retryFollows);
    },
  );
  const sent = ctx.sent;
  if (sent === undefined) throw new TypeError("Multi-source fitted prompt is unavailable");
  const answer = multiSourceAnswerResult(
    response,
    sent,
    ctx.answerOptions.currentQuestion ?? question,
    ctx.modelId,
    currentContextProfileForModel(ctx.deps, ctx.modelId),
  );
  return withPluralSynthesisUsage(answer, ctx.synthesisBudget, countsBefore);
}

async function multiSourceGatewayAttempt(
  ctx: MultiSourceGatewayContext,
  question: string,
  packs: readonly LabeledPack[],
  retryFollows: (error: unknown) => boolean,
): Promise<NormalizedResponse | undefined> {
  const accounting = currentContextProfileForModel(ctx.deps, ctx.modelId)?.tokenAccounting;
  const options = multiSourceRemainingPromptOptions(ctx, packs, accounting);
  const sent = fittedMultiSourcePrompt(
    question,
    packs,
    currentContentRedactor(ctx.deps),
    options,
    ctx.correlationId,
  );
  ctx.sent = sent;
  if (
    sent.sentReferenceCount === 0 &&
    ctx.answerOptions.answerOnlyContextAvailable !== true &&
    options.ownAssessmentPolicy !== "allowed"
  )
    return undefined;
  logGroundedPromptSelection(
    ctx.correlationId,
    { ...sent, sentEvidencePacks: sent.packs.map((entry) => entry.pack) },
    multiSourceInputTokens(packs, options),
    accounting,
  );
  const grants = multiSourceSynthesisGrants(ctx, packs);
  return callPluralGroundedSynthesis({
    retryFollows,
    deps: ctx.deps,
    evidenceCount: sent.sentReferenceCount,
    model: ctx.model,
    signal: ctx.signal,
    budget: ctx.synthesisBudget,
    grants,
    accounting,
    request: {
      modelId: ctx.modelId,
      messages: sent.messages,
      stream: false,
      maxOutputTokens: Math.min(
        modelWindowAwareBudget(ctx.deps, ctx.modelId).modelOutputTokensMax,
        grants.outputTokensMax - ctx.synthesisBudget.pendingUsage().completionTokens,
      ),
      logContext: { correlationId: ctx.correlationId },
    },
  });
}

function multiSourceSynthesisGrants(
  ctx: MultiSourceGatewayContext,
  packs: readonly LabeledPack[],
): GroundedSynthesisAttemptOptions {
  const elapsed = [
    ctx.originalBudget.elapsedMsMax,
    ...packs.map((entry) => entry.pack.budget.elapsedMsMax),
  ].filter((limit): limit is number => limit !== null);
  return {
    inputTokensMax: remainingMultiSourceResource(
      ctx.originalBudget.modelInputTokensMax,
      packs,
      "modelInputTokensMax",
      "modelInputTokens",
    ),
    outputTokensMax: remainingMultiSourceResource(
      ctx.originalBudget.modelOutputTokensMax,
      packs,
      "modelOutputTokensMax",
      "modelOutputTokens",
    ),
    ...(elapsed.length === 0 ? {} : { deadlineAtMs: ctx.startedAtMs + Math.min(...elapsed) }),
    signal: ctx.signal,
  };
}

function remainingMultiSourceResource(
  max: number,
  packs: readonly LabeledPack[],
  budgetKey: "modelInputTokensMax" | "modelOutputTokensMax",
  usageKey: "modelInputTokens" | "modelOutputTokens",
): number {
  const original = Math.min(
    max,
    packs.reduce((sum, entry) => sum + entry.pack.budget[budgetKey], 0),
  );
  return Math.max(0, original - packs.reduce((sum, entry) => sum + entry.pack.usage[usageKey], 0));
}

function multiSourceRemainingPromptOptions(
  ctx: MultiSourceGatewayContext,
  packs: readonly LabeledPack[],
  accounting: GroundedGatewayPromptOptions["tokenAccounting"],
): GroundedGatewayPromptOptions {
  const options = groundedPromptOptions(ctx.deps, ctx.modelId, accounting);
  return {
    ...options,
    historyPlan: ctx.deps.groundedHistory,
    protectedSkill:
      ctx.answerOptions.userMessageId === undefined
        ? undefined
        : ctx.deps.store.markdownSkills.forTurn(ctx.answerOptions.userMessageId),
    ownAssessmentPolicy: currentOwnAssessmentPolicy(ctx.deps),
    callerInputTokensMax: multiSourceSynthesisGrants(ctx, packs).inputTokensMax,
  };
}

function multiSourceRepairPrompt(
  ctx: MultiSourceGatewayContext,
  question: string,
  original: string,
  options: GroundedAnswerOptions,
): ReturnType<typeof fittedMultiSourcePrompt> | undefined {
  const packs = ctx.sent?.packs;
  if (packs === undefined) return undefined;
  const accounting = currentContextProfileForModel(ctx.deps, ctx.modelId)?.tokenAccounting;
  const promptOptions = groundedPromptOptions(ctx.deps, ctx.modelId, accounting);
  try {
    const fitted = fittedMultiSourcePrompt(
      `${question}\n\n${buildCitationRepairPrompt(original)}`,
      packs,
      currentContentRedactor(ctx.deps),
      {
        ...promptOptions,

        protectedSkill:
          ctx.answerOptions.userMessageId === undefined
            ? undefined
            : ctx.deps.store.markdownSkills.forTurn(ctx.answerOptions.userMessageId),
        ownAssessmentPolicy: currentOwnAssessmentPolicy(ctx.deps),
        callerInputTokensMax: options.modelInputTokensMax ?? 0,
      },
      ctx.correlationId,
    );
    return fitted.packs === packs ? fitted : undefined;
  } catch (error) {
    if (error instanceof ContextOverflowError || error instanceof CallerAttemptAdmissionError)
      return undefined;
    throw error;
  }
}

async function multiSourceGatewayRepair(
  ctx: MultiSourceGatewayContext,
  question: string,
  original: string,
  options: GroundedAnswerOptions,
): Promise<GroundedAnswerResult> {
  const countsBefore = capturePluralSynthesisCounts(ctx.synthesisBudget);
  const sent = multiSourceRepairPrompt(ctx, question, original, options);
  if (sent === undefined || ctx.synthesisBudget.remaining() <= 0)
    return uninvokedCitationRepair(original);
  const signal = multiSourceRepairSignal(ctx.signal, options);
  if (signal === undefined) return uninvokedCitationRepair(original);
  logMultiSourceRepairPrompt(ctx, sent, options);
  if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs)
    return uninvokedCitationRepair(original);
  ensureNotCancelled(signal);
  const response = await callPluralGroundedSynthesis({
    purpose: "citation-repair",
    deps: ctx.deps,
    evidenceCount: sent.sentReferenceCount,
    model: ctx.model,
    signal,
    budget: ctx.synthesisBudget,
    grants: {
      inputTokensMax: options.modelInputTokensMax ?? 0,
      outputTokensMax: options.modelOutputTokensMax ?? 0,
      signal,
      deadlineAtMs: options.deadlineAtMs,
    },
    accounting: currentContextProfileForModel(ctx.deps, ctx.modelId)?.tokenAccounting,
    request: {
      modelId: ctx.modelId,
      messages: sent.messages,
      stream: false,
      maxOutputTokens: options.modelOutputTokensMax,
      logContext: { correlationId: ctx.correlationId },
    },
  });
  assertUsableAssistantContent(response.content.trim(), ctx.modelId);
  return withPluralSynthesisUsage(
    {
      content: response.content.trim(),
      usage: { promptTokens: 0, completionTokens: 0 },
      sentEvidencePacks: sent.packs.map((entry) => entry.pack),
      modelInvoked: true,
    },
    ctx.synthesisBudget,
    countsBefore,
  );
}

function logMultiSourceRepairPrompt(
  ctx: MultiSourceGatewayContext,
  sent: ReturnType<typeof fittedMultiSourcePrompt>,
  options: GroundedAnswerOptions,
): void {
  logGroundedPromptSelection(
    ctx.correlationId,
    { ...sent, sentEvidencePacks: sent.packs.map((entry) => entry.pack) },
    Math.min(
      options.modelInputTokensMax ?? 0,
      multiSourceInputTokens(sent.packs, groundedPromptOptions(ctx.deps, ctx.modelId, undefined)),
    ),
    currentContextProfileForModel(ctx.deps, ctx.modelId)?.tokenAccounting,
  );
}

export function uninvokedCitationRepair(content: string): GroundedAnswerResult {
  return { content, modelInvoked: false, usage: { promptTokens: 0, completionTokens: 0 } };
}

function multiSourceRepairSignal(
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

function multiSourceAnswerResult(
  response: NormalizedResponse | undefined,
  sent: ReturnType<typeof fittedMultiSourcePrompt>,
  question: string,
  modelId: string,
  profile: ReturnType<typeof currentContextProfileForModel>,
): GroundedAnswerResult {
  const content = response?.content.trim() ?? connectedSearchNoEvidenceAnswer(question);
  if (response !== undefined) assertUsableAssistantContent(content, modelId);
  const packs = sent.packs.map((entry) => entry.pack);
  return {
    content,
    modelInvoked: response !== undefined,
    noEvidence: sent.sentReferenceCount === 0,
    usage: {
      promptTokens: response?.usage.promptTokens ?? 0,
      completionTokens: response?.usage.completionTokens ?? 0,
    },
    evidenceScopeIndex: buildInsufficiencyScopeIndex(packs),
    sentEvidencePacks: packs,
    filesInPrompt: sentGroundedFileCount(packs),
    ...(response === undefined
      ? {}
      : { promptContext: sentPromptContext(sent, response.usage.promptTokens, profile) }),
  };
}

// ─── Retrieved-source record + worker ─────────────────────────────────────────

const MAX_RETRIEVAL_CONCURRENCY = 4;

interface RetrievedSource {
  readonly sourceScopeFingerprint: string;
  readonly label: string;
  readonly pack: ConnectedContextPack;
  readonly elapsedMs: number;
  readonly scope: SelectedScope;
  readonly plan: RetrievalOnlyOutput["plan"];
  readonly declarationScopeIndexFor?: RetrievalOnlyOutput["declarationScopeIndexFor"];
}

/** Reuse canonical admission for declared paths; only final sent excerpts establish read-state. */
export function verifiedPluralInsufficiencyScopeIndex(
  sources: readonly Pick<RetrievalOnlyOutput, "declarationScopeIndexFor">[],
  content: string,
  sentPacks: readonly ConnectedContextPack[],
  discovered?: ReadonlyMap<string, GroundedInsufficiencyDeclaration["state"]>,
): ReadonlyMap<string, GroundedInsufficiencyDeclaration["state"]> {
  const paths = declaredInsufficiencyPaths(content);
  const inventory = new Map(buildInsufficiencyScopeIndex([], discovered));
  for (const source of sources) {
    for (const [path, state] of source.declarationScopeIndexFor?.(paths) ?? []) {
      inventory.set(path, state);
    }
  }
  return buildInsufficiencyScopeIndex(sentPacks, inventory);
}

interface SkippedScope {
  readonly label: string;
  readonly message: string;
}

interface RetrievalOutcome {
  readonly retrieved: readonly RetrievedSource[];
  readonly skipped: readonly SkippedScope[];
  readonly firstError: RouteResult | undefined;
}

export interface MultiSourceAskInput extends GroundedRetrievalContinuityInput {
  /** Verified discovered paths; only actual sent evidence promotes a path to read-state. */
  readonly insufficiencyScopeIndex?: ReadonlyMap<string, GroundedInsufficiencyDeclaration["state"]>;
  readonly sourceScopeFingerprints?: ReadonlyMap<ChatConnectedScope, string>;
  readonly retrievalContent?: string | undefined;
  readonly chat: Chat;
  readonly scopes: readonly ChatConnectedScope[];
  readonly content: string;
  readonly answerContent?: string | undefined;
  readonly answerOnlyContextAvailable?: boolean | undefined;
  readonly clientTurnId?: string | undefined;
  readonly commitTurnId?: string | undefined;
  readonly userMessage?: ChatMessage | undefined;
  readonly modelId: string;
  readonly contextProfile: UiHandlerDeps["contextProfile"];
  readonly deps: UiHandlerDeps;
  readonly retriever: GroundedRetriever;
  readonly answerer: MultiSourceAnswerer;
  readonly signal: AbortSignal;
  // Upfront-skipped sources (inaccessible/denied at canonicalization time). Merged into the
  // `source-skipped` uncertainty entries so the caller sees which folders were omitted.
  readonly preSkipped?: readonly { readonly label: string; readonly message: string }[];
  /** The request's correlation, joined by every diagnostic of this ask. */
  readonly correlationId?: string | undefined;
  /** Test seam (KEIKO-0237): supply the entailment stage instead of building it from `deps`. */
  readonly entailmentStageFactory?: EntailmentStageFactory;
}

// GRD-006: classify a thrown per-source retrieve error. A recoverable workspace error becomes a
// skip (with the mapped RouteResult preserved as the all-bad fallback); anything else returns
// undefined so the caller re-throws it to the outer handler (ClarificationNeededError, cancel, …).
function classifyPerSourceRetrieveError(
  error: unknown,
  label: string,
  correlationId: string | undefined,
  deps: UiHandlerDeps,
  sourceIndex: number,
):
  | {
      readonly skipped: SkippedScope;
      readonly mapped: RouteResult;
      readonly validationFailure?: GroundedPackValidationFailure;
    }
  | undefined {
  const validationFailure = caughtGroundedPackValidation(error);
  if (validationFailure !== undefined) {
    recordGroundedPackValidation(
      deps,
      correlationId,
      validationFailure,
      "source-skipped",
      sourceIndex,
    );
    return {
      skipped: { label, message: GROUNDED_PACK_VALIDATION_MESSAGE },
      mapped: internalError(GROUNDED_PACK_VALIDATION_MESSAGE, correlationId),
      validationFailure,
    };
  }
  const mapped = mappedWorkspaceError(error, { correlationId });
  if (mapped === undefined) return undefined;
  const body = mapped.body as { readonly error?: { readonly message?: unknown } };
  const safeMessage =
    typeof body.error?.message === "string"
      ? body.error.message
      : "Connected source is not readable.";
  return {
    skipped: { label, message: safeMessage },
    mapped,
  };
}

interface RetrieveAccumulator {
  readonly retrieved: (RetrievedSource | undefined)[];
  readonly skipped: SkippedScope[];
  firstError: RouteResult | undefined;
  firstValidationFailure?: {
    readonly failure: GroundedPackValidationFailure;
    readonly sourceIndex: number;
  };
}

function rememberSkippedSource(
  acc: RetrieveAccumulator,
  classified: NonNullable<ReturnType<typeof classifyPerSourceRetrieveError>>,
  sourceIndex: number,
): void {
  acc.skipped.push(classified.skipped);
  acc.firstError ??= classified.mapped;
  if (classified.validationFailure !== undefined) {
    acc.firstValidationFailure ??= { failure: classified.validationFailure, sourceIndex };
  }
}

function classifyReturnedPack(
  ctx: MultiSourceAskInput,
  pack: ConnectedContextPack,
  label: string,
  sourceIndex: number,
): ReturnType<typeof classifyPerSourceRetrieveError> {
  const validationFailure = inspectGroundedPack(pack, {
    deps: ctx.deps,
    correlationId: ctx.correlationId,
    outcome: "source-skipped",
    sourceIndex,
  });
  if (validationFailure === undefined) return undefined;
  return {
    skipped: { label, message: GROUNDED_PACK_VALIDATION_MESSAGE },
    mapped: internalError(GROUNDED_PACK_VALIDATION_MESSAGE, ctx.correlationId),
    validationFailure,
  };
}

// Retrieve one source into the shared accumulator. GRD-006: a recoverable workspace error skips
// just that source (preserving the all-bad 400 fallback in `firstError`); any other error
// propagates to the outer handler.
async function retrieveOneSource(
  ctx: MultiSourceAskInput,
  query: RetrievalQuery,
  perScopeBudgets: readonly ExplorationBudget[],
  labels: readonly string[],
  acc: RetrieveAccumulator,
  i: number,
): Promise<void> {
  ensureNotCancelled(ctx.signal);
  const cs = ctx.scopes[i];
  const label = labels[i];
  if (cs === undefined || label === undefined) return;
  const budget = perScopeBudgets[i] ?? DEFAULT_EXPLORATION_BUDGET;
  const scope = buildSelectedScopeFrom(ctx.chat, cs, deriveScopeIdFrom(ctx.chat, cs, i));
  let out: Awaited<ReturnType<GroundedRetriever>>;
  try {
    const workspaceFs = groundedScopeWorkspaceFs(cs);
    out = await ctx.retriever(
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
    const classified = classifyPerSourceRetrieveError(error, label, ctx.correlationId, ctx.deps, i);
    if (classified === undefined) throw error; // non-workspace error → outer handler
    rememberSkippedSource(acc, classified, i);
    return;
  }
  const classified = classifyReturnedPack(ctx, out.pack, label, i);
  if (classified !== undefined) {
    rememberSkippedSource(acc, classified, i);
    return;
  }
  acc.retrieved[i] = {
    label,
    pack: out.pack,
    elapsedMs: out.elapsedMs,
    scope,
    plan: out.plan,
    declarationScopeIndexFor: out.declarationScopeIndexFor,
    sourceScopeFingerprint: groundedSourceScopeFingerprint(scope, cs, ctx.sourceScopeFingerprints),
  };
}

async function retrieveAllSources(
  ctx: MultiSourceAskInput,
  query: RetrievalQuery,
  perScopeBudgets: readonly ExplorationBudget[],
  labels: readonly string[],
): Promise<RetrievalOutcome | RouteResult> {
  const acc: RetrieveAccumulator = {
    retrieved: new Array<RetrievedSource | undefined>(ctx.scopes.length),
    skipped: [],
    firstError: undefined,
  };
  await mapWithConcurrency(
    ctx.scopes,
    MAX_RETRIEVAL_CONCURRENCY,
    (_scope, index, signal) =>
      retrieveOneSource({ ...ctx, signal }, query, perScopeBudgets, labels, acc, index),
    ctx.signal,
  );
  ensureNotCancelled(ctx.signal);
  const sources = acc.retrieved.filter((source): source is RetrievedSource => source !== undefined);
  const skipped = acc.skipped;
  const firstError = acc.firstError;
  if (sources.length === 0 && firstError !== undefined) {
    const validation = acc.firstValidationFailure;
    if (firstError.status === 500 && validation !== undefined) {
      recordGroundedPackValidation(
        ctx.deps,
        ctx.correlationId,
        validation.failure,
        "request-failed",
        validation.sourceIndex,
      );
    }
    return firstError;
  }
  return { retrieved: sources, skipped, firstError };
}

interface SourceCitationBundle {
  readonly source: RetrievedSource;
  readonly sentPack: ConnectedContextPack;
  readonly citations: readonly GroundedEvidenceCitation[];
  readonly labeledCitations: readonly GroundedEvidenceCitation[];
}

export function groundedSourceScopeFingerprint(
  scope: SelectedScope,
  connectedScope?: ChatConnectedScope,
  selectedFingerprints?: ReadonlyMap<ChatConnectedScope, string>,
): string {
  if (connectedScope !== undefined && selectedFingerprints !== undefined) {
    const fingerprint = selectedFingerprints.get(connectedScope);
    if (fingerprint === undefined)
      throw new TypeError("Selected source attribution is unavailable");
    return fingerprint;
  }
  const input = chatConnectedScopeFingerprintInput({
    root: scope.workspaceRoot,
    kind: scope.kind,
    relativePaths: scope.relativePaths,
    connectedAtMs: 0,
  });
  if (input === undefined) throw new TypeError("Connected source identity is unavailable");
  return createHash("sha256").update(input).digest("hex");
}

function labelAnswerCitations(
  citations: readonly GroundedEvidenceCitation[],
  sourceLabel: string,
  redactor: Redactor,
  sourceScopeFingerprint?: string,
  sourceId?: string,
): readonly GroundedEvidenceCitation[] {
  return citations.map((citation) => ({
    ...citation,
    source: redactString(redactor, sourceLabel),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(sourceScopeFingerprint === undefined ? {} : { sourceScopeFingerprint }),
  }));
}

export function buildLabeledAnswerCitations(
  pack: ConnectedContextPack,
  assistantContent: string,
  sourceLabel: string,
  redactor: Redactor,
): readonly GroundedEvidenceCitation[] {
  return labelAnswerCitations(
    buildAnswerCitations(pack, assistantContent, (value) => redactString(redactor, value)),
    sourceLabel,
    redactor,
  );
}

function sourceCitationBundles(
  sources: readonly RetrievedSource[],
  redactor: Redactor,
  assistantContent: string,
  sentPacks: readonly ConnectedContextPack[],
): readonly SourceCitationBundle[] {
  const projected = buildSourcedAnswerCitations(sentPacks, assistantContent, (value) =>
    redactString(redactor, value),
  );
  return sources.map((source, index) => {
    const sourceId = citationSourceIdForIndex(index);
    const citations = projected
      .filter((entry) => entry.sourceId === sourceId)
      .map((entry) => entry.citation);
    const observed = withSentSelectionDiagnostics(source.pack, sentPacks, Date.now());
    return {
      source: {
        ...source,
        pack: observed,
      },
      sentPack: withSentEvidenceInventory(observed, sentPacks),
      citations,
      labeledCitations: labelAnswerCitations(
        citations,
        source.label,
        redactor,
        source.sourceScopeFingerprint,
        sourceId,
      ),
    };
  });
}

function mergedCitations(
  bundles: readonly SourceCitationBundle[],
): readonly GroundedEvidenceCitation[] {
  const citations = bundles.flatMap((bundle) => bundle.labeledCitations);
  return [...citations].sort((a, b) => b.score - a.score);
}

function mergedUncertainty(
  sources: readonly RetrievedSource[],
  skipped: readonly SkippedScope[],
  preSkipped: readonly { readonly label: string; readonly message: string }[],
  redactor: Redactor,
): readonly GroundedUncertainty[] {
  const fromPacks = sources.flatMap((src) =>
    src.pack.uncertainty.map((u) => ({ kind: u.kind, claim: redactString(redactor, u.claim) })),
  );
  const allSkipped = [
    ...preSkipped.map((s) => ({ label: s.label, message: s.message })),
    ...skipped,
  ];
  const fromSkipped = allSkipped.map((entry) => ({
    kind: "source-skipped",
    claim: redactString(redactor, `Source ${entry.label} skipped: ${entry.message}`),
  }));
  return [...fromPacks, ...fromSkipped];
}

// Persists ONE evidence run per source, each naming the root that source actually searched (L1
// honesty rule, mirrored from the single path). Returns the FIRST source's run id, which the
// answer surfaces as its primary evidenceRunId, plus the full set for audit discovery.
function persistPerSourceEvidence(
  ctx: MultiSourceAskInput,
  bundles: readonly SourceCitationBundle[],
  completedSynthesisCallCount: number | undefined,
): {
  readonly firstRunId: string | undefined;
  readonly runIds: readonly string[];
} {
  let firstRunId: string | undefined;
  const runIds: string[] = [];
  for (const [ordinal, { source: src, sentPack, citations }] of bundles.entries()) {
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
        pack: sentPack,
        retrievedFileCount: src.pack.files.length,
        citationCount: citations.length,
        completedSynthesisCallCount,
        elapsedMs: src.elapsedMs,
        startedAt,
        finishedAt,
        ...groundedContextAssemblyInput({ contextProfile: ctx.contextProfile }, sentPack),
      },
      {
        store: ctx.deps.evidenceStore,
        env: ctx.deps.env,
        additionalSecrets: currentRedactionSecrets(ctx.deps),
        costClassResolver: resolveCostClass,
        onRetentionDeleted: evidenceRetentionObserver("grounded-qa-multi-source"),
      },
    );
    firstRunId ??= runId;
    runIds.push(runId);
  }
  return { firstRunId, runIds };
}

function noSourceAnswerMarkers(
  assistant: GroundedAnswerResult,
  redactor: Redactor,
): readonly GroundedUncertainty[] {
  if (assistant.noEvidence !== true) return [];
  const marker = noEvidenceMarker(Date.now());
  return [{ kind: marker.kind, claim: redactString(redactor, marker.claim) }];
}

function multiSourceAnswerSummaries(
  ctx: MultiSourceAskInput,
  bundles: ReturnType<typeof sourceCitationBundles>,
  modelInvoked: boolean,
): readonly GroundedAnswerContextPackSummary[] {
  return bundles.map(({ source: src, citations }) =>
    buildGroundedAnswerContextPackSummary(
      src.pack,
      modelInvoked ? citations.length : 0,
      src.elapsedMs,
      groundedContextSummaryInput({ contextProfile: ctx.contextProfile }, src.pack),
    ),
  );
}

function bundleSources(bundles: readonly SourceCitationBundle[]): readonly RetrievedSource[] {
  return bundles.map((bundle) => bundle.source);
}

function assembleMultiSourceAnswer(
  ctx: MultiSourceAskInput,
  sources: readonly RetrievedSource[],
  skipped: readonly SkippedScope[],
  assistant: RepairedMultiSourceAnswer,
  ids: PersistedMultiSourceExchange & {
    // GEN-AI-GROUNDING-002/-003 (RB-4): the multi-source path abstained (no usable evidence across
    // any source). Suppress citations and skip per-source evidence persistence.
    readonly abstained: boolean;
  },
): GroundedAnswer {
  const redactor = currentContentRedactor(ctx.deps);
  const modelInvoked =
    assistant.modelInvoked ?? (!ids.abstained || ctx.answerOnlyContextAvailable === true);
  const citationBundles = sourceCitationBundles(
    sources,
    redactor,
    assistant.content,
    finalMultiSourceEvidence(assistant, sources),
  );
  const citations = modelInvoked ? mergedCitations(citationBundles) : [];
  const summaries = multiSourceAnswerSummaries(ctx, citationBundles, modelInvoked);
  const { firstRunId, runIds } = ids.abstained
    ? { firstRunId: undefined, runIds: [] as readonly string[] }
    : persistPerSourceEvidence(ctx, citationBundles, assistant.completedSynthesisCallCount);
  // GEN-AI-GROUNDING-001/-008 (RB-4): reconcile the model's inline citations against the merged
  // evidence packs the model actually received; flag references to un-retrieved files.
  const reconciliationUncertainty = modelInvoked
    ? buildMultiSourceReconciliationUncertainty(assistant, sources, redactor, ctx.correlationId)
    : [];
  return {
    groundingKind: "connected-context",
    userMessageId: ids.userMessageId,
    assistantMessageId: ids.assistantMessageId,
    ...(firstRunId === undefined ? {} : { evidenceRunId: firstRunId }),
    evidenceRunIds: runIds,
    content: ids.content,
    ...groundedAnswerEvidenceFields(assistant),
    citations,
    uncertainty: assessmentAwareUncertainty(assistant.content, [
      ...mergedUncertainty(bundleSources(citationBundles), skipped, ctx.preSkipped ?? [], redactor),
      ...reconciliationUncertainty,
      ...noSourceAnswerMarkers(assistant, redactor),
    ]),
    omittedCount: sources.reduce((acc, src) => acc + connectedContextOmittedCount(src.pack), 0),
    elapsedMs: sources.reduce((acc, src) => acc + src.elapsedMs, 0),
    contextPack: withMergedAssistantUsage(mergeContextPackSummaries(summaries), assistant),
    ...(modelInvoked && assistant.promptContext !== undefined
      ? { promptContext: assistant.promptContext }
      : {}),
  };
}

// Folds the answer's model-token usage into the merged multi-source context-pack summary.
function withMergedAssistantUsage(
  mergedSummary: ReturnType<typeof mergeContextPackSummaries>,
  assistant: GroundedAnswerResult,
): ReturnType<typeof mergeContextPackSummaries> {
  return {
    ...mergedSummary,
    ...(assistant.filesInPrompt === undefined ? {} : { filesInPrompt: assistant.filesInPrompt }),
    usage: {
      ...mergedSummary.usage,
      modelInputTokens: mergedSummary.usage.modelInputTokens + assistant.usage.promptTokens,
      modelOutputTokens: mergedSummary.usage.modelOutputTokens + assistant.usage.completionTokens,
    },
  };
}

function finalMultiSourceEvidence(
  assistant: GroundedAnswerResult,
  sources: readonly RetrievedSource[],
): readonly ConnectedContextPack[] {
  return assistant.sentEvidencePacks ?? sources.map((source) => source.pack);
}

// Wire-projected reconciliation markers (unsupported-citation + incomplete-answer) for the
// multi-source path. Mirrors the single-source reconciliation in runGroundedExploration.
function buildMultiSourceReconciliationUncertainty(
  assistant: RepairedMultiSourceAnswer,
  sources: readonly RetrievedSource[],
  redactor: Redactor,
  correlationId: string | undefined,
): readonly GroundedUncertainty[] {
  const nowMs = Date.now();
  const reconciliation = reconcileAndLogInlineCitations(
    assistant.content,
    buildPackCitationIndex(finalMultiSourceEvidence(assistant, sources)),
    correlationId,
    {
      answerKind: assistant.answerKind,
      citationBehaviour: assistant.citationBehaviour,
      citationRepairDisposition: assistant.citationRepairDisposition,
      ...multiSourceInsufficiencyObservation(assistant),
    },
  );
  const unsupported = unsupportedCitationMarker(reconciliation.unsupported, nowMs);
  const missing =
    unsupported === undefined && reconciliation.citedScopePaths.size === 0
      ? missingCitationMarkerFor(assistant.content, nowMs, assistant.answerKind)
      : undefined;
  const markers = [
    ...(unsupported === undefined ? [] : [unsupported]),
    ...(missing === undefined ? [] : [missing]),
    ...(assistant.finishReason === "length" ? [incompleteAnswerMarker(nowMs)] : []),
  ];
  return markers.map((m) => ({ kind: m.kind, claim: redactString(redactor, m.claim) }));
}

// Knowledge M1.2 (#2563): folder scopes carry no capsule, so entailment is governed only by whether
// a compatible judge model is configured. Abstained or inert ⇒ the assembled answer is unchanged.
async function applyMultiSourceEntailment(
  ctx: MultiSourceAskInput,
  assembled: GroundedAnswer,
  assistant: GroundedAnswerResult,
  retrieved: readonly RetrievedSource[],
  modelInvoked: boolean,
): Promise<GroundedAnswer> {
  if (!modelInvoked) {
    return assembled;
  }
  const stage =
    ctx.entailmentStageFactory !== undefined
      ? ctx.entailmentStageFactory({ capsules: [], modelId: ctx.modelId, signal: ctx.signal })
      : createEntailmentStage(
          ctx.deps,
          [],
          ctx.modelId,
          // The request's correlation, so the verdict line joins the ask (PR #3678 review).
          { diagnostics: ctx.deps.diagnostics, correlationId: ctx.correlationId },
          ctx.signal,
        );
  if (stage === undefined) {
    return assembled;
  }
  return appendGroundedAnswerEntailment(
    assembled,
    stage,
    assistant.content,
    finalMultiSourceEvidence(assistant, retrieved),
    currentContentRedactor(ctx.deps),
  );
}

interface PersistedMultiSourceExchange {
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly content: string;
}

function persistMultiSourceExchange(
  ctx: MultiSourceAskInput,
  assistant: GroundedAnswerResult,
): PersistedMultiSourceExchange {
  const [userMessage, assistantMessage] = persistGroundedExchange(
    ctx.deps,
    ctx.chat.id,
    redactString(currentContentRedactor(ctx.deps), ctx.content),
    redactString(currentContentRedactor(ctx.deps), assistant.content),
    ctx.userMessage,
  );
  return {
    userMessageId: userMessage.id,
    assistantMessageId: assistantMessage.id,
    content: assistantMessage.content,
  };
}

function recordMultiSourceAnswer(
  ctx: MultiSourceAskInput,
  retrieved: readonly RetrievedSource[],
  answer: GroundedAnswer,
  assistantMessageId: string,
  abstained: boolean,
): void {
  ctx.deps.store.attachGroundedAnswer(assistantMessageId, answer);
  if (abstained) return;
  registerGroundedTurn(
    {
      assistantMessageId,
      chatId: ctx.chat.id,
      workspaceRoot: retrieved[0]?.pack.scope.workspaceRoot ?? ctx.chat.projectPath,
      ...(answer.evidenceRunId === undefined ? {} : { evidenceRunId: answer.evidenceRunId }),
      packs: retrieved.map((source) => source.pack),
    },
    ctx.commitTurnId ?? ctx.clientTurnId,
  );
}

function withAnswerDuration(answer: GroundedAnswer, startedAtMs: number): GroundedAnswer {
  if (answer.groundingKind !== "connected-context") return answer;
  const elapsedMs = Math.max(0, Date.now() - startedAtMs);
  return { ...answer, elapsedMs, contextPack: { ...answer.contextPack, elapsedMs } };
}

export async function runMultiSourceAsk(ctx: MultiSourceAskInput): Promise<RouteResult> {
  const startedAtMs = Date.now();
  const query = buildQuery(ctx.retrievalContent ?? ctx.content, () => Date.now());
  const labels = sourceLabels(ctx.scopes);
  const perScopeBudgets = splitExplorationBudgets(
    modelWindowAwareBudget(ctx.deps, ctx.modelId),
    ctx.scopes,
    query,
  );
  let outcome: RetrievalOutcome | RouteResult;
  try {
    outcome = await retrieveAllSources(ctx, query, perScopeBudgets, labels);
  } catch (error) {
    const failure =
      ctx.signal.aborted && error === ctx.signal.reason
        ? new CancelledError("grounded request cancelled")
        : error;
    return mapMultiSourceError(failure, ctx.deps, ctx.correlationId);
  }
  if (isRouteResult(outcome)) {
    return outcome;
  }
  const { retrieved, skipped } = outcome;
  // GEN-AI-GROUNDING-002/-003 (RB-4): abstain BEFORE the model call when no source carries usable
  // evidence — the folders path must not answer confidently over zero evidence, and no grounded
  // evidence manifest may be persisted.
  const noRetrievedEvidence = !packsHaveUsableEvidence(retrieved.map((s) => s.pack));
  const assistant = await answerMultiSource(ctx, retrieved, noRetrievedEvidence, startedAtMs);
  if (isRouteResult(assistant)) {
    return assistant;
  }
  ensureNotCancelled(ctx.signal);
  const abstained = noRetrievedEvidence || assistant.noEvidence === true;
  const persisted = persistMultiSourceExchange(ctx, assistant);
  const answer = await applyMultiSourceEntailment(
    ctx,
    assembleMultiSourceAnswer(ctx, retrieved, skipped, assistant, {
      ...persisted,
      abstained,
    }),
    assistant,
    retrieved,
    assistant.modelInvoked ?? (!abstained || ctx.answerOnlyContextAvailable === true),
  );
  ensureNotCancelled(ctx.signal);
  const completedAnswer = withToolResultsAsSource(
    withAnswerDuration(answer, startedAtMs),
    ctx.deps.chatToolTurn,
  );
  recordMultiSourceAnswer(ctx, retrieved, completedAnswer, persisted.assistantMessageId, abstained);
  return { status: 200, body: completedAnswer };
}

function isRouteResult(
  value: RetrievalOutcome | RouteResult | GroundedAnswerResult,
): value is RouteResult {
  return "status" in value;
}

// Produces the multi-source answer: a deterministic no-evidence answer when abstaining (no model
// call), otherwise the model answer over the merged packs. Returns a RouteResult on failure so
// runMultiSourceAsk stays under the LOC bound (GEN-AI-GROUNDING-002/-003, RB-4).
async function answerMultiSource(
  ctx: MultiSourceAskInput,
  retrieved: readonly RetrievedSource[],
  abstained: boolean,
  startedAtMs: number,
): Promise<RepairedMultiSourceAnswer | RouteResult> {
  ensureNotCancelled(ctx.signal);
  if (
    abstained &&
    ctx.answerOnlyContextAvailable !== true &&
    currentOwnAssessmentPolicy(ctx.deps) !== "allowed"
  ) {
    return {
      content: connectedSearchNoEvidenceAnswer(ctx.content),
      answerKind: "refusal",
      usage: { promptTokens: 0, completionTokens: 0 },
    };
  }
  const observeCitationBehaviour = citationBehaviourObserverFor(
    ctx.deps,
    ctx.modelId,
    ctx.correlationId,
  );
  try {
    const assistant = await normalizedMultiSourceAnswer(ctx, retrieved);
    ensureNotCancelled(ctx.signal);
    const scopeIndex = verifiedPluralInsufficiencyScopeIndex(
      retrieved,
      assistant.content,
      assistant.sentEvidencePacks ?? [],
      ctx.insufficiencyScopeIndex,
    );
    const validated = {
      ...assistant,
      insufficiencyDeclarations: undefined,
      ...validateGroundedAnswerEvidence(assistant.content, scopeIndex, ctx.content),
    };
    return await repairMultiSourceAnswer(
      ctx,
      retrieved,
      validated,
      startedAtMs,
      observeCitationBehaviour,
    );
  } catch (error) {
    return mapMultiSourceError(error, ctx.deps, ctx.correlationId);
  }
}

function sourcePromptPack(ctx: MultiSourceAskInput, source: RetrievedSource): LabeledPack {
  const requiredEvidenceAtomIds = assistantReferenceExcerptIds(
    source.pack,
    (ctx.assistantReferents ?? []).filter(
      (reference) => reference.sourceScopeFingerprint === source.sourceScopeFingerprint,
    ),
  );
  return {
    label: source.label,
    pack: source.pack,
    ...(requiredEvidenceAtomIds.length === 0 ? {} : { requiredEvidenceAtomIds }),
  };
}

async function normalizedMultiSourceAnswer(
  ctx: MultiSourceAskInput,
  retrieved: readonly RetrievedSource[],
): Promise<GroundedAnswerResult> {
  const answer = normalizeGroundedAnswerPayload(
    await ctx.answerer(
      ctx.answerContent ?? ctx.content,
      retrieved.map((source) => sourcePromptPack(ctx, source)),
    ),
  );
  return normalizeGroundedAnswerAssessment(
    answer,
    currentOwnAssessmentPolicy(ctx.deps),
    ctx.correlationId,
    ctx.content,
    undefined,
    retrieved.length > 0 &&
      retrieved.every((source) => source.plan.targetDecision?.conversationOnly === true) &&
      !packsHaveUsableEvidence(finalMultiSourceEvidence(answer, retrieved)),
  );
}

interface RepairedMultiSourceAnswer extends GroundedAnswerResult {
  readonly citationRepairDisposition?: CitationRepairDisposition;
}

function multiSourceInsufficiencyObservation(
  assistant: GroundedAnswerResult,
): CitationReconciliationMetadata {
  const counts = assistant.insufficiencyObservation;
  return counts === undefined
    ? {}
    : {
        insufficiencyDeclaredCount: counts.declaredCount,
        declaredInScopeCount: counts.inScopeCount,
        declaredUnreadInScopeCount: counts.unreadInScopeCount,
        declaredNotInScopeCount: counts.notInScopeCount,
      };
}

function multiSourceRepairPack(
  ctx: MultiSourceAskInput,
  sources: readonly RetrievedSource[],
): ConnectedContextPack | undefined {
  const first = sources[0]?.pack;
  if (first === undefined) return undefined;
  const budget = modelWindowAwareBudget(ctx.deps, ctx.modelId);
  const elapsedLimits = [
    budget.elapsedMsMax,
    ...sources.map((source) => source.pack.budget.elapsedMsMax),
  ].filter((limit): limit is number => limit !== null);
  return {
    ...first,
    usage: {
      ...first.usage,
      modelInputTokens: sources.reduce(
        (sum, source) => sum + source.pack.usage.modelInputTokens,
        0,
      ),
      modelOutputTokens: sources.reduce(
        (sum, source) => sum + source.pack.usage.modelOutputTokens,
        0,
      ),
    },
    budget: {
      ...budget,
      elapsedMsMax: elapsedLimits.length === 0 ? null : Math.min(...elapsedLimits),
      modelInputTokensMax: Math.min(
        budget.modelInputTokensMax,
        sources.reduce((sum, source) => sum + source.pack.budget.modelInputTokensMax, 0),
      ),
      modelOutputTokensMax: Math.min(
        budget.modelOutputTokensMax,
        sources.reduce((sum, source) => sum + source.pack.budget.modelOutputTokensMax, 0),
      ),
    },
  };
}

async function repairMultiSourceAnswer(
  ctx: MultiSourceAskInput,
  sources: readonly RetrievedSource[],
  assistant: GroundedAnswerResult,
  startedAtMs: number,
  observeCitationBehaviour: ReturnType<typeof citationBehaviourObserverFor>,
): Promise<RepairedMultiSourceAnswer> {
  const pack = multiSourceRepairPack(ctx, sources);
  if (pack === undefined) return assistant;
  let budgetRefused = false;
  const repair = ctx.answerer.repair;
  const repairContext = {
    question: ctx.answerContent ?? ctx.content,
    pack,
    answer: assistant,
    nowMs: Date.now,
    ...(pack.budget.elapsedMsMax === null
      ? {}
      : { deadlineAtMs: startedAtMs + pack.budget.elapsedMsMax }),
    ...(repair === undefined
      ? {}
      : {
          invokeRepair: async (
            original: string,
            options: GroundedAnswerOptions,
          ): Promise<GroundedAnswerPayload> => {
            const result = normalizeGroundedAnswerPayload(
              await repair(ctx.answerContent ?? ctx.content, pack, original, options),
            );
            budgetRefused = result.modelInvoked === false;
            return result;
          },
        }),
    deps: {
      answerer: pluralSynthesisMetadata(ctx.answerer),
      signal: ctx.signal,
      reliableCitationBehaviour: citationBehaviourFor(ctx.deps, ctx.modelId),
      observeCitationBehaviour,
      toolTurn: ctx.deps.chatToolTurn,
    },
  };
  const repaired = await repairGroundedAnswer(repairContext);
  const finalAnswer = finalPluralRepairAnswer(repairContext, repaired, budgetRefused);
  recordMultiSourceRepair(ctx, sources, finalAnswer, repaired.failure);
  return finalAnswer;
}

function recordMultiSourceRepair(
  ctx: Pick<MultiSourceAskInput, "deps" | "correlationId">,
  sources: readonly RetrievedSource[],
  answer: GroundedAnswerResult & { readonly citationRepairDisposition: CitationRepairDisposition },
  failure: unknown,
): void {
  recordPluralGroundedAnswer(
    sources.map((source) => source.pack),
    answer,
    answer.citationRepairDisposition,
    ctx.correlationId,
    failure,
    currentOwnAssessmentPolicy(ctx.deps),
  );
}

export function finalPluralRepairAnswer(
  context: GroundedRepairContext,
  repaired: GroundedRepairResult,
  budgetRefused: boolean,
): GroundedAnswerResult & { readonly citationRepairDisposition: CitationRepairDisposition } {
  return {
    ...observeGroundedCitationBehaviour({ ...context, answer: repaired.answer }),
    citationRepairDisposition: budgetRefused ? "skipped-budget" : repaired.disposition,
  };
}

function declarationMatchesScope(path: string, scope: SelectedScope): boolean {
  if (scope.kind === "workspace-root") return true;
  return scope.relativePaths.some(
    (selected) =>
      path === selected || (scope.kind === "directory" && path.startsWith(`${selected}/`)),
  );
}

function pluralAnswerForPack(
  pack: ConnectedContextPack,
  packs: readonly ConnectedContextPack[],
  answer: GroundedAnswerResult,
): GroundedAnswerResult {
  const sent = (answer.sentEvidencePacks ?? []).filter(
    (entry) =>
      entry.scope.scopeId === pack.scope.scopeId &&
      entry.scope.workspaceRoot === pack.scope.workspaceRoot,
  );
  const declarations = (answer.insufficiencyDeclarations ?? []).filter((declaration) => {
    const matches = packs.filter((entry) =>
      declarationMatchesScope(declaration.scopePath, entry.scope),
    );
    return matches.length === 1 && matches[0] === pack;
  });
  return {
    ...answer,
    sentEvidencePacks: sent,
    filesInPrompt: sentGroundedFileCount(sent),
    insufficiencyDeclarations: declarations,
    insufficiencyObservation: {
      declaredCount: declarations.length,
      inScopeCount: declarations.length,
      unreadInScopeCount: declarations.filter(
        (declaration) => declaration.state === "unread-in-scope",
      ).length,
      notInScopeCount: 0,
    },
  };
}

export function recordPluralGroundedAnswer(
  packs: readonly ConnectedContextPack[],
  answer: GroundedAnswerResult,
  disposition: CitationRepairDisposition,
  correlationId: string | undefined,
  failure?: unknown,
  ownAssessmentPolicy?: OwnAssessmentPolicy,
): void {
  for (const pack of packs)
    logGroundedAnswerForPack(
      pack,
      pluralAnswerForPack(pack, packs, answer),
      disposition,
      correlationId,
      failure,
      ownAssessmentPolicy,
    );
}

export function recordPluralCitationRepairFailure(
  deps: Pick<UiHandlerDeps, "diagnostics" | "redactor">,
  correlationId: string | undefined,
  error: unknown,
): void {
  emitServerDiagnostic(deps.diagnostics, {
    ...serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "POST /api/chats/messages/grounded",
      source: "grounded.qa.citation-repair",
      error,
      redact: (message): string => deps.redactor(message) as string,
    }),
    code: "GROUNDED_CITATION_REPAIR_FAILED",
  });
}

function mapMultiSourceError(
  error: unknown,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult {
  if (error instanceof ClarificationNeededError) {
    return clarificationRequest(clarificationUserMessage(error));
  }
  const workspaceResult = mappedWorkspaceError(error, { correlationId });
  if (workspaceResult !== undefined) return workspaceResult;
  // The request's correlation, so a local refusal's diagnostic joins the ask (PR #3678 review).
  const gatewayResult = mappedGatewayError(error, deps, correlationId);
  if (gatewayResult !== undefined) return gatewayResult;
  throw error;
}
