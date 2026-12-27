import { ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS } from "./activity-line-fields.js";
import { CODE_REDACTION_REVISION } from "@oscharko-dev/keiko-security/redaction";
import {
  hasRecursiveTraversalQuery,
  CANONICAL_MANIFEST_BASENAMES,
  DEFAULT_SEARCH_LIMITS,
  FileTooLargeError,
  PathDeniedError,
  PathEscapeError,
  RepoSearchUnsupportedFileError,
  WorkspaceNotFoundError,
  WorkspaceReadError,
  isEcosystemLockfile,
  candidateBucketForPath,
  detectWorkspaceAt,
  decodeTextFileBytes,
  endpointContractAdapter,
  findFiles,
  gitHistoryAdapter,
  isCanonicalMetadataFile,
  isEcosystemSourceFile,
  isGeneratedArtifactPath,
  isDenied,
  readExcerpt,
  resolveWithinWorkspace,
  searchText,
  symbolGraphAdapter,
  type ReadExcerptResult,
  type ReadExcerptRequest,
  type SearchLimits,
  type SearchResult,
  type SearchScope,
  type SemanticSearchProvider,
  type WorkspaceDirEntry,
  type WorkspaceFs,
  type WorkspaceIndex,
  type WorkspaceIndexPreparationReport,
  type WorkspaceInfo,
  type WorkspaceStat,
  containedRealPathInfo,
  evidenceAtomStableId,
} from "@oscharko-dev/keiko-workspace";
import type { RepositorySemanticFreshnessObservation } from "./grounded-repo-semantic-search.js";
import {
  groundedSemanticFreshnessSummary,
  staleSemanticMarker,
  type GroundedSemanticFreshnessSummary,
  type GroundedSemanticProviderFactory,
  type GroundedSemanticRequest,
  type SemanticRefreshUsageGrant,
} from "./grounded-semantic-request.js";
import type { ServerDiagnosticSink } from "./diagnostics-log.js";
import type { GitProcessRunner } from "@oscharko-dev/keiko-git";
import { observeWorktreeRecency, type WorktreeRecencyResult } from "./grounded-worktree-recency.js";
import {
  createWorktreeRecencySnapshot,
  type WorktreeRecencySnapshot,
} from "./grounded-worktree-request.js";
import {
  logGroundedAnswerActivity,
  type FollowUpConfiguration,
} from "./grounded-answer-activity.js";
import {
  followUpGroundedAnswer,
  type FollowUpObservation,
  type FollowUpResult,
} from "./grounded-follow-up.js";
import {
  admissibleDeclaredScopePath,
  isOrdinaryFolderDocumentPath,
  type ExplicitPathAdmission,
  type ExplicitPathObservation,
} from "./grounded-explicit-paths.js";
import {
  declaredInsufficiencyPaths,
  connectedSearchNoEvidenceAnswer,
  buildPackCitationIndex,
  incompleteAnswerMarker,
  missingCitationMarkerFor,
  noEvidenceMarker,
  packHasUsableEvidence,
  unsupportedCitationMarker,
} from "./grounded-faithfulness.js";
import {
  splitOwnAssessmentForPolicy,
  type OwnAssessmentPolicy,
} from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import {
  normalizeGroundedAnswerAssessment,
  isGroundedAssessmentOnly,
} from "./grounded-answer-assessment.js";
import {
  repairGroundedAnswer,
  observeGroundedCitationBehaviour,
  type GroundedRepairResult,
} from "./grounded-answer-repair.js";
import type {
  CitationRepairDisposition,
  GroundedCitationBehaviour,
  GroundedAnswerEvidenceDeclaration,
  GroundedRerankerDiagnostics,
  GroundedPromptContextWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  singleSentEvidencePack,
  validateSingleAnswerEvidence,
  withSentSelectionDiagnostics,
} from "./grounded-answer-evidence.js";
import { uncertaintyForSentEvidence } from "./connected-folder-tool-evidence.js";
import {
  rerankGroundedCandidates,
  type PreselectionRerankerResult,
} from "./grounded-preselection-reranker.js";
import {
  selectionQuality,
  lowConfidenceSelectionMarker,
  withContextualHintConfidence,
} from "./grounded-selection-quality.js";
import {
  captureContextualFallbackCandidates,
  currentContextualFallbackOrder,
  currentContextualFallbackGroups,
  type ContextualFallbackCandidate,
} from "./grounded-contextual-fallback.js";
import {
  orderDistinctEvidenceCandidates,
  type RankingSelectionObservation,
} from "./grounded-candidate-ordering.js";
import {
  admitDiagnosticReferences,
  type DiagnosticReferenceObservation,
} from "./grounded-diagnostic-references.js";
// Grounded repository Q&A orchestrator (Epic #177, Issue #185). Composes the connected-context
// layers — #181 exploration planner, #179 lexical search facade, #180 structural adapters,
// #182 candidate ranker, and #183 context-pack assembler — into a single linear pipeline that
// produces a redacted `ConnectedContextPack` plus an assistant-content string. The model call
// is injected through the `GroundedAnswerer` seam so production can route through the Model
// Gateway while tests can keep deterministic answerers.
//
// Pure orchestration: the only IO this module performs is delegated through the workspace
// package's already-bounded WorkspaceFs port. Path validation is enforced by every composed
// layer at its own boundary, so this file does not re-validate scope paths.

import {
  directoryCleanupTracker,
  observeDirectoryIteration,
} from "./grounded-directory-iteration.js";
import {
  type CitationReconciliationMetadata,
  logAnswerAssessment,
  type AnswerAssessmentIdentity,
  reconcileAndLogInlineCitations,
} from "./grounded-citation-log.js";
import {
  createSymbolReadFailureObserver,
  type SymbolReadFailureObserver,
} from "./grounded-symbol-diagnostics.js";
import { mergeOverviewListing } from "./grounded-overview-fallback.js";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { dirname as parentDirectory, resolve } from "node:path";
import {
  connectedContextOmittedCount,
  connectedContextOmittedCounts,
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  DEFAULT_EXPLORATION_BUDGET,
  MAX_OMITTED_CONTEXT_ENTRIES,
  isValidScopePath,
  type CandidateFile,
  type CandidateOmissionReason,
  type ConnectedContextPack,
  type ContextCoverageDiagnostics,
  type ContextPackDiagnostics,
  type ContextSelectionDiagnostics,
  type ContinuityReferentSource,
  type EvidenceAtom,
  type ExplorationBudget,
  type ExplorationUsage,
  type OmittedContextEntry,
  type RetrievalQuery,
  type SelectedScope,
  type UncertaintyMarker,
  type UncertaintyMarkerKind,
} from "@oscharko-dev/keiko-contracts/connected-context";
import type { ContentRedactionPolicy, ContextProfile } from "@oscharko-dev/keiko-contracts";

import {
  activityLogErrorKindOr,
  activityLogEvent,
  classifyErrorKind,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogFields,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  advanceRing,
  applyUsage,
  assembleContextPack,
  canContinue,
  classifyRetrievalIntent,
  requestsDependencyMetadata,
  complete,
  contextPackIndexKey,
  extractAnchors,
  DEFAULT_FILTER_OPTIONS,
  absoluteRelevanceFloor,
  weightsForIntent,
  filterCandidates,
  planAndGovern,
  rankCandidates,
  isDirectEvidenceLookup,
  isGeneratedRankingPath,
  requiresRelationshipOrHistoryRings,
  resolveQueryTargetDecision,
  extractRetrievalChannels,
  searchReferenceAnchors,
  type QueryTargetDecision,
  type ClarificationPrompt,
  type ClarificationReason,
  type ExcerptWindow,
  type ExplorationPlan,
  type FilterOptions,
  type GovernorState,
  type MicroIndex,
  type RerankerSeam,
  type RetrievalIntent,
  type RetrievalRing,
  type SearchAnchor,
  type SearchReference,
} from "@oscharko-dev/keiko-workflows";

import {
  isAllowedContainedPathParent,
  isCanonicalAllowedContainedPath,
} from "@oscharko-dev/keiko-workspace/internal/realpath-policy";
import {
  createStructuralAdapterRequestContext,
  createEcosystemStructureAdapters,
  importGraphAdapter,
  runStructuralAdapters,
  repositorySourceLines,
  structuralLineLooksLikeSymbolDefinition,
  type RepositorySourceLine,
  type StructuralAdapterRequestContext,
  type StructuralRequestContextDiagnostics,
  type StructuralAdapterRegistry,
  type StructuralCoverageDiagnostics,
  testSourcePairingAdapter,
} from "@oscharko-dev/keiko-workspace/code-intelligence";
import { CancelledError, ERROR_CODES } from "@oscharko-dev/keiko-model-gateway";
import { iterateSequentialResults, mapWithConcurrency } from "./bounded-concurrency.js";
import {
  BoundedMetadataPaths,
  MetadataRetention,
  type MetadataRetentionObservation,
} from "./grounded-metadata-retention.js";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import {
  isWorkspacePathSnapshotCurrent,
  nodeWorkspaceFs,
  type WorkspaceDescriptorReadCompleteness,
  type WorkspaceDescriptorUtf8Read,
  type WorkspaceFileReader,
  type WorkspaceHardLinkPolicy,
} from "@oscharko-dev/keiko-workspace/internal/fs";
import { preserveOwnedRootAuthority } from "@oscharko-dev/keiko-workspace/internal/owned-root-preserve";
import {
  normalizeGroundedAnswerPayload,
  type GroundedAnswerPayload,
  type GroundedAnswerResult,
} from "./grounded-answer.js";

import type { EntailmentStage } from "./grounded-entailment-stage.js";
import {
  collectDiscoveredSymbolTraceEvidence,
  collectFollowSymbolTraceEvidence,
  contextualDiscoveredSymbolTraceRequested,
  GROUNDED_TRACE_SEARCH_LIMITS,
  type RouteTraceCoverage,
  type RouteTraceCoverageEntry,
} from "./grounded-symbol-trace.js";
import {
  defaultGitFileHistoryEvidenceProvider,
  type GitFileHistoryEvidenceProvider,
} from "./grounded-git-history-evidence.js";
import { ConnectedDocumentCache } from "./connected-document-reader.js";
import { RequestDirectoryListings } from "./grounded-directory-listings.js";
import { logConnectedDocuments, selectFolderDocuments } from "./grounded-folder-documents.js";
import {
  collectConnectedDocumentEvidence,
  isConnectedDocumentPath,
  isExtractableConnectedDocumentPath,
  documentProjectionUsage,
  type DocumentEvidenceResult,
} from "./grounded-document-evidence.js";
import {
  certifiedContentPaths,
  certifiedSourceDescriptorPaths,
  type ContentEvidenceIdentity,
  selectGroundedCandidateFiles,
  ordinaryRelativeFloor,
  pathOnlyEvidencePaths,
  selectGroundedEvidenceAtoms,
  tracePriority,
} from "./grounded-evidence-selection.js";
import { directDefinitionSymbol } from "./grounded-query-shape.js";

import { KnownFitScopeContext, type ScopeContextObservation } from "./grounded-scope-context.js";
import {
  emptyNamedDirectoryFocus,
  FocusDescriptorCollector,
  focusDocumentPaths,
  isWithinDirectories,
  NAMED_DIRECTORY_FOCUS_MAX_OBSERVED_FILES,
  namedDirectoryTerms,
  namedScopeDirectories,
  retainFocusFiles,
  type FocusRetention,
  type NamedDirectoryFocusObservation,
  type NamedDirectoryFocusState,
  type NamedDirectoryMatch,
} from "./grounded-named-directory-focus.js";
import {
  attachContextBudgetDiagnostics,
  deriveGroundedContextAssembly,
} from "./grounded-context-diagnostics.js";
import { correlationIdOrUnknown } from "./correlation.js";
import {
  createServerLogger,
  errorKindOf,
  reportServerLogFailure,
  startLogTimer,
  type ServerLogEvent,
  type ServerLogger,
  type ServerLogSink,
} from "./observability/index.js";
import {
  causeChain,
  contentFreeErrorClass,
  safeProperty,
  keikoStackFrames,
} from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "./process-log-sink.js";
import { AbortDeadlineRaceError, raceAbortDeadline } from "./abort-race.js";
import {
  resolveRecordedWorkspaceRoot,
  isExpectedWorkspaceRootFailure,
} from "./workspace-root-denial-log.js";

const SEARCH_CONNECTED_CONTEXT_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.started",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.started",
  fields: {
    scopeKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["workspace-root", "directory", "files", "invalid"],
    },
    relativePathCount: { type: "integer", dataClass: "count", required: true },
    explicitConnection: { type: "boolean", dataClass: "closed-enum", required: true },
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["natural-language", "exact-symbol", "file-pattern", "regex", "invalid"],
    },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    inputStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["valid", "invalid"],
    },
    caseSensitive: { type: "boolean", dataClass: "closed-enum", required: false },
    maxResults: { type: "integer", dataClass: "count", required: false },
    searchCallsMax: { type: "integer", dataClass: "count", required: false },
    filesReadMax: { type: "integer", dataClass: "count", required: false },
    filesReadBounded: { type: "boolean", dataClass: "closed-enum", required: true },
    excerptBytesMax: { type: "integer", dataClass: "count", required: false },
    modelInputTokensMax: { type: "integer", dataClass: "count", required: false },
    modelOutputTokensMax: { type: "integer", dataClass: "count", required: false },
    elapsedMsMax: { type: "integer", dataClass: "duration", required: false },
    elapsedMsBounded: { type: "boolean", dataClass: "closed-enum", required: true },
    rerankCallsMax: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.started.line"],
  releaseImpact: "patch",
});

const SEARCH_CONNECTED_CONTEXT_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.completed",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.completed",
  fields: {
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    activityDetailStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "unavailable"],
    },
    retrievalIntent: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "project-metadata",
        "repository-overview",
        "targeted-code-search",
        "diagnostic-search",
        "conversational-follow-up",
        "clarification-needed",
      ],
    },
    retrievalTargetDecision: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["literal-search", "direct-fact", "contextual"],
    },
    retrievalTargetCount: { type: "integer", dataClass: "count", required: false },
    retrievalAnchorCount: { type: "integer", dataClass: "count", required: false },
    plannedRingCount: { type: "integer", dataClass: "count", required: false },
    executedRingKinds: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 3,
      values: ["lexical", "structural", "git-history"],
    },
    skippedRingKinds: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 3,
      values: ["lexical", "structural", "git-history"],
    },
    stoppedRingKinds: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 3,
      values: ["lexical", "structural", "git-history"],
    },
    augmentationDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-reached", "used", "skipped"],
    },
    ringSkipReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 5,
      values: [
        "no-git-metadata",
        "ordinary-document",
        "literal-absence",
        "complete-exact-lookup",
        "verified-target-context",
        "explicit-target-unavailable",
      ],
    },
    augmentationSkipped: { type: "boolean", dataClass: "closed-enum", required: false },
    usageSearchCalls: { type: "integer", dataClass: "count", required: false },
    usageFilesRead: { type: "integer", dataClass: "count", required: false },
    usageExcerptBytes: { type: "integer", dataClass: "count", required: false },
    excerptAnchoredWindowCount: { type: "integer", dataClass: "count", required: false },
    excerptReadWindowCount: { type: "integer", dataClass: "count", required: false },
    usageModelInputTokens: { type: "integer", dataClass: "count", required: false },
    usageModelOutputTokens: { type: "integer", dataClass: "count", required: false },
    usageElapsedMs: { type: "integer", dataClass: "duration", required: false },
    usageRerankCalls: { type: "integer", dataClass: "count", required: false },
    selectedFileCount: { type: "integer", dataClass: "count", required: false },
    scopeContextSelectedFileCount: { type: "integer", dataClass: "count", required: false },
    contextSelectedExcerptCount: { type: "integer", dataClass: "count", required: false },
    contextSelectedExcerptEstimatedTokens: { type: "integer", dataClass: "count", required: false },
    contextBudgetPressure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["low", "moderate", "high", "exceeded"],
    },
    contextRecencyLayoutApplied: { type: "boolean", dataClass: "closed-enum", required: false },
    omittedCount: { type: "integer", dataClass: "count", required: false },
    uncertaintyCount: { type: "integer", dataClass: "count", required: false },
    scopeIncompleteUncertaintyCount: { type: "integer", dataClass: "count", required: false },
    budgetClippedUncertaintyCount: { type: "integer", dataClass: "count", required: false },
    toolUnavailableUncertaintyCount: { type: "integer", dataClass: "count", required: false },
    unsupportedClaimUncertaintyCount: { type: "integer", dataClass: "count", required: false },
    entailmentUnavailableUncertaintyCount: { type: "integer", dataClass: "count", required: false },
    coverageStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-reported", "incomplete", "complete"],
    },
    coverageReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 7,
      values: [
        "aborted",
        "file-cap",
        "match-cap",
        "timeout",
        "depth-pruned",
        "io-error",
        "unrepresentable-path",
      ],
    },
    coverageFilesDiscovered: { type: "integer", dataClass: "count", required: false },
    coverageFilesScanned: { type: "integer", dataClass: "count", required: false },
    coverageFilesSkipped: { type: "integer", dataClass: "count", required: false },
    coverageDepthPruned: { type: "integer", dataClass: "count", required: false },
    coverageMaxFilesPruned: { type: "integer", dataClass: "count", required: false },
    retrievalReadBudgetBlocked: { type: "boolean", dataClass: "closed-enum", required: false },
    retrievalElapsedBudgetBlocked: { type: "boolean", dataClass: "closed-enum", required: false },
    retrievalWorkspaceIndexProviderStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-evaluated", "available", "unavailable"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  diagnosticWhen: [{ field: "activityDetailStatus", values: ["unavailable"] }],
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.completed.line"],
  releaseImpact: "patch",
});

const SEARCH_CONNECTED_CONTEXT_COMPLETION_DETAILS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.completion-details",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.completionDetails",
  fields: {
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    metadataRetentionLimit: { type: "integer", dataClass: "count", required: false },
    augmentationSkipReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "no-git-metadata",
        "ordinary-document",
        "literal-absence",
        "complete-exact-lookup",
        "verified-target-context",
        "budget-exhausted",
        "explicit-target-unavailable",
      ],
    },
    activityDetailStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "unavailable"],
    },
    excerptOmittedRangeCount: { type: "integer", dataClass: "count", required: false },
    excerptTruncatedWindowCount: { type: "integer", dataClass: "count", required: false },
    excerptUnreadFileCount: { type: "integer", dataClass: "count", required: false },
    excerptServedQueryFacetCount: { type: "integer", dataClass: "count", required: false },
    excerptStopReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 3,
      values: ["file-grant", "byte-grant", "deadline"],
    },
    scopeContextState: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["applied", "empty", "overflow", "incomplete-traversal", "gate-refused"],
    },
    scopeContextObservedFileCount: { type: "integer", dataClass: "count", required: false },
    scopeContextRetainedFileCount: { type: "integer", dataClass: "count", required: false },
    scopeContextChargedBytes: { type: "integer", dataClass: "count", required: false },
    scopeContextCapacityBytes: { type: "integer", dataClass: "count", required: false },
    structuralContextCount: { type: "integer", dataClass: "count", required: false },
    structuralCandidateInventoryBuildCount: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
    structuralCandidateFileCount: { type: "integer", dataClass: "count", required: false },
    structuralCandidateDirectoryCount: { type: "integer", dataClass: "count", required: false },
    structuralCodeIndexBuildCount: { type: "integer", dataClass: "count", required: false },
    structuralSymbolGraphBuildCount: { type: "integer", dataClass: "count", required: false },
    structuralImportGraphBuildCount: { type: "integer", dataClass: "count", required: false },
    structuralEndpointGraphBuildCount: { type: "integer", dataClass: "count", required: false },
    structuralFileSearchCount: { type: "integer", dataClass: "count", required: false },
    structuralTextSearchCount: { type: "integer", dataClass: "count", required: false },
    indexProviderStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-evaluated", "available", "unavailable"],
    },
    indexSearchMode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "not-evaluated",
        "unused",
        "live-scan",
        "live-fallback",
        "persistent-cold",
        "persistent-warm",
        "persistent-reconciled",
        "request-local-cold",
        "request-local-warm",
        "request-local-reconciled",
      ],
    },
    indexLoadStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-attempted", "hit", "miss", "mixed", "failed"],
    },
    indexSaveStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-attempted", "succeeded", "unfinished", "failed"],
    },
    indexIndexedRecords: { type: "integer", dataClass: "count", required: false },
    indexReusedRecords: { type: "integer", dataClass: "count", required: false },
    indexStaleRecords: { type: "integer", dataClass: "count", required: false },
    indexSearchCount: { type: "integer", dataClass: "count", required: false },
    searchCitationDirectiveClauseCount: { type: "integer", dataClass: "count", required: false },
    indexReportCount: { type: "integer", dataClass: "count", required: false },
    indexFallbackSearchCount: { type: "integer", dataClass: "count", required: false },
    indexBypassedSearchCount: { type: "integer", dataClass: "count", required: false },
    indexLoadFailures: { type: "integer", dataClass: "count", required: false },
    indexSaveFailures: { type: "integer", dataClass: "count", required: false },
    workspaceIoReadDirCalls: { type: "integer", dataClass: "count", required: false },
    workspaceIoReadDirEntries: { type: "integer", dataClass: "count", required: false },
    workspaceIoStatCalls: { type: "integer", dataClass: "count", required: false },
    workspaceIoRealPathCalls: { type: "integer", dataClass: "count", required: false },
    workspaceIoExistsCalls: { type: "integer", dataClass: "count", required: false },
    workspaceIoContentReadCalls: { type: "integer", dataClass: "count", required: false },
    workspaceIoContentReadBytes: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  diagnosticWhen: [{ field: "activityDetailStatus", values: ["unavailable"] }],
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.completion-details.line"],
  releaseImpact: "patch",
});

const SEARCH_CONNECTED_CONTEXT_SELECTION_DETAILS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.selection-details",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.selectionDetails",
  fields: {
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    worktreeStatusDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-git", "unavailable", "applied", "skipped-budget"],
    },
    worktreeStatusDurationMs: { type: "integer", dataClass: "count", required: false },
    semanticStaleFallbackCount: { type: "integer", dataClass: "count", required: false },
    semanticRefreshedFileCount: { type: "integer", dataClass: "count", required: false },
    semanticRefreshEmbeddingCallCount: { type: "integer", dataClass: "count", required: false },
    semanticRefreshReadFileCount: { type: "integer", dataClass: "count", required: false },
    semanticRefreshReadBytesUpperBound: { type: "integer", dataClass: "count", required: false },
    semanticRefreshInputTokenUpperBound: { type: "integer", dataClass: "count", required: false },
    recentPathHintCount: { type: "integer", dataClass: "count", required: false },
    recentPathHitCount: { type: "integer", dataClass: "count", required: false },
    worktreeObservedFileCount: { type: "integer", dataClass: "count", required: false },
    worktreeDeletedFileCount: { type: "integer", dataClass: "count", required: false },
    basenameCollisionGroupCount: { type: "integer", dataClass: "count", required: false },
    basenameDedupDemotedCount: { type: "integer", dataClass: "count", required: false },
    addressedBasenameDedupDemotedCount: { type: "integer", dataClass: "count", required: false },
    exactPathSignalPresentCount: { type: "integer", dataClass: "count", required: false },
    pathSegmentSignalPresentCount: { type: "integer", dataClass: "count", required: false },
    directoryProximityTieBreakCount: { type: "integer", dataClass: "count", required: false },
    floorReferenceKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["ordinary-p75", "no-ordinary", "files-scope"],
    },
    relativeFloorPermille: { type: "integer", dataClass: "count", required: false },
    strongestOrdinaryScorePermille: { type: "integer", dataClass: "count", required: false },
    absoluteFloorPermille: { type: "integer", dataClass: "count", required: false },
    keepOneFallbackApplied: { type: "boolean", dataClass: "closed-enum", required: false },
    fallbackRankingSource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["candidate-score", "lexical-producer"],
    },
    selectionConfidence: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["high", "low"],
    },
    rerankerDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["unconfigured", "applied", "failed", "skipped-budget", "skipped-literal"],
    },
    reranked: { type: "boolean", dataClass: "closed-enum", required: false },
    rerankFailedCalls: { type: "integer", dataClass: "count", required: false },
    rerankerCandidateCount: { type: "integer", dataClass: "count", required: false },
    rerankerDocumentCount: { type: "integer", dataClass: "count", required: false },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
    stackTraceFrameCount: { type: "integer", dataClass: "count", required: false },
    stackTraceExternalFrameCount: { type: "integer", dataClass: "count", required: false },
    continuityReferentSource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "none",
        "previous-user-question",
        "assistant-paths",
        "assistant-declaration",
        "assistant-paths-and-declaration",
      ],
    },
    continuityReferentCount: { type: "integer", dataClass: "count", required: false },
    continuityAdmittedCount: { type: "integer", dataClass: "count", required: false },
    continuityRejectedCount: { type: "integer", dataClass: "count", required: false },
    excerptOrdinaryRangeCount: { type: "integer", dataClass: "count", required: false },
    excerptOrdinaryServedRangeCount: { type: "integer", dataClass: "count", required: false },
    excerptDeferredDefinitionRangeCount: { type: "integer", dataClass: "count", required: false },
    requestedStaticCallCycleCount: { type: "integer", dataClass: "count", required: false },
    plannedStaticCallCycleCount: { type: "integer", dataClass: "count", required: false },
    contextualDefinitionSeedCount: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  diagnosticWhen: [{ field: "rerankerDisposition", values: ["failed"] }],
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: [
    "search.connected-context.selection-details.line",
    "search.connected-context.path-ranking.line",
    "search.connected-context.selection-quality.line",
    "search.connected-context.continuity.line",
  ],
  releaseImpact: "patch",
});

// Discovery churn and drops of the actual walk (#4434, #4435, #4431) and the Windows system
// entries it pruned (#4437): by closed cause and as a count only. Absent when no coverage was
// reported.
const DISCOVERY_CHURN_ACTIVITY_FIELDS = {
  discoveryUnavailableEntryCount: { type: "integer", dataClass: "count", required: false },
  discoveryVanishedEntryCount: { type: "integer", dataClass: "count", required: false },
  discoveryMembershipRetryCount: { type: "integer", dataClass: "count", required: false },
  discoveryIgnoredCount: { type: "integer", dataClass: "count", required: false },
  discoveryDeniedCount: { type: "integer", dataClass: "count", required: false },
  discoveryUnrepresentablePathCount: { type: "integer", dataClass: "count", required: false },
  discoverySkippedLinkCount: { type: "integer", dataClass: "count", required: false },
  discoveryUnavailableDirectoryCount: { type: "integer", dataClass: "count", required: false },
  discoveryOversizedDirectoryCount: { type: "integer", dataClass: "count", required: false },
  discoverySystemNoisePrunedCount: { type: "integer", dataClass: "count", required: false },
} as const;

// #4429: every count of the named-subfolder read is optional; absent when no folder was named.
const NAMED_DIRECTORY_COUNT_FIELD = {
  type: "integer",
  dataClass: "count",
  required: false,
} as const;

const SEARCH_CONNECTED_CONTEXT_EVIDENCE_DETAILS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.evidence-details",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.logSourceEvidenceDetails",
  fields: {
    ...DISCOVERY_CHURN_ACTIVITY_FIELDS,
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    // #4456: code index builds whose parsed source budget ended the source list.
    codeIndexSourceBudgetReachedCount: { type: "integer", dataClass: "count", required: false },
    activityDetailStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "unavailable"],
    },
    codeRedactionRevision: { type: "integer", dataClass: "count", required: false },
    sourceDescriptorPathCount: { type: "integer", dataClass: "count", required: false },
    // #4429: the subfolder a question named, read as its own bounded subtree. Counts only.
    namedDirectoryFocusState: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "no-match",
        "applied",
        "partial",
        "empty",
        "skipped-budget",
        "skipped-stopped",
        "incomplete-traversal",
      ],
    },
    namedDirectoryCount: NAMED_DIRECTORY_COUNT_FIELD,
    namedDirectoryAmbiguousTermCount: NAMED_DIRECTORY_COUNT_FIELD,
    namedDirectoryCandidateFileCount: NAMED_DIRECTORY_COUNT_FIELD,
    namedDirectoryObservedFileCount: NAMED_DIRECTORY_COUNT_FIELD,
    namedDirectoryRetainedFileCount: NAMED_DIRECTORY_COUNT_FIELD,
    namedDirectoryDocumentCount: NAMED_DIRECTORY_COUNT_FIELD,
    namedDirectoryChargedBytes: NAMED_DIRECTORY_COUNT_FIELD,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.evidence-details.line"],
  releaseImpact: "patch",
});

const SEARCH_CONNECTED_CONTEXT_SOURCE_DETAILS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.source-details",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.sourceDetails",
  fields: {
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    activityDetailStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "unavailable"],
    },
    directEvidenceLookup: { type: "boolean", dataClass: "closed-enum", required: false },
    explicitSelectionAtomCount: { type: "integer", dataClass: "count", required: false },
    stackTraceDetected: { type: "boolean", dataClass: "closed-enum", required: false },
    stackTraceInScopeFrameCount: { type: "integer", dataClass: "count", required: false },
    stackTraceAdmittedPathCount: { type: "integer", dataClass: "count", required: false },
    testSourcePairCount: { type: "integer", dataClass: "count", required: false },
    referenceChannelCount: { type: "integer", dataClass: "count", required: false },
    metadataInjectionReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["intent", "pattern", "none"],
    },
    explicitPathAnchorCount: { type: "integer", dataClass: "count", required: false },
    explicitPathAdmittedCount: { type: "integer", dataClass: "count", required: false },
    explicitPathRejectedCount: { type: "integer", dataClass: "count", required: false },
    explicitPathRejectionReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: false,
      maxItems: 8,
      values: [
        "outside-scope",
        "denied",
        "missing",
        "ignored",
        "generated",
        "binary",
        "size-exceeded",
        "unsupported-format",
      ],
    },
    explicitLineHintCount: { type: "integer", dataClass: "count", required: false },
    basenameDiscoveryTermCount: { type: "integer", dataClass: "count", required: false },
    basenameDiscoveryMatchCount: { type: "integer", dataClass: "count", required: false },
    unrepresentablePathCount: { type: "integer", dataClass: "count", required: false },
    reusedEvidenceAtomCount: { type: "integer", dataClass: "count", required: false },
    semanticProviderDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-evaluated", "unavailable", "suppressed", "not-used", "used", "rejected"],
    },
    semanticProviderCallCount: { type: "integer", dataClass: "count", required: false },
    overviewListingFallback: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-evaluated", "not-needed", "used", "skipped-budget", "skipped-stopped"],
    },
    semanticRejectedAtomCount: { type: "integer", dataClass: "count", required: false },
    primaryContentPathCount: { type: "integer", dataClass: "count", required: false },
    metadataUnavailableInspectionCount: { type: "integer", dataClass: "count", required: false },
    metadataObservedCount: { type: "integer", dataClass: "count", required: false },
    metadataRetainedCount: { type: "integer", dataClass: "count", required: false },
    metadataDiscardedCount: { type: "integer", dataClass: "count", required: false },
    metadataOmittedDetailCount: { type: "integer", dataClass: "count", required: false },
    omittedDetailRetainedCount: { type: "integer", dataClass: "count", required: false },
    omittedDetailsClipped: { type: "boolean", dataClass: "closed-enum", required: false },
    omittedOutsideScopeCount: { type: "integer", dataClass: "count", required: false },
    omittedBinaryCount: { type: "integer", dataClass: "count", required: false },
    omittedGeneratedCount: { type: "integer", dataClass: "count", required: false },
    omittedIgnoredCount: { type: "integer", dataClass: "count", required: false },
    omittedSizeExceededCount: { type: "integer", dataClass: "count", required: false },
    omittedNearDuplicateCount: { type: "integer", dataClass: "count", required: false },
    omittedLowRelevanceCount: { type: "integer", dataClass: "count", required: false },
    omittedRedactedOnlyCount: { type: "integer", dataClass: "count", required: false },
    omittedBudgetExhaustedCount: { type: "integer", dataClass: "count", required: false },
    omittedToolUnavailableCount: { type: "integer", dataClass: "count", required: false },
    omittedUnsupportedFormatCount: { type: "integer", dataClass: "count", required: false },
    omittedNoTextLayerCount: { type: "integer", dataClass: "count", required: false },
    omittedMalformedDocumentCount: { type: "integer", dataClass: "count", required: false },
    omittedEncryptedDocumentCount: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  diagnosticWhen: [
    { field: "activityDetailStatus", values: ["unavailable"] },
    { field: "semanticRejectedAtomCount", positive: true },
    { field: "unrepresentablePathCount", positive: true },
    { field: "metadataUnavailableInspectionCount", positive: true },
  ],
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: [
    "search.connected-context.source-details.line",
    "search.connected-context.explicit-admission.line",
    "search.connected-context.diagnostic-references.line",
  ],
  releaseImpact: "patch",
});

const SEARCH_METADATA_UNAVAILABLE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.metadata-unavailable",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.metadataUnavailable",
  fields: {
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    scopePathDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "permission-denied",
        "filesystem-unavailable",
        "containment-denied",
        "directory-changed",
        "streaming-unavailable",
        "deadline",
        "unexpected",
      ],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "failure-cluster",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.metadata-unavailable.line"],
  releaseImpact: "patch",
});

const SEARCH_CONNECTED_CONTEXT_CLARIFICATION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.clarification-needed",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.clarification",
  fields: {
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    clarificationReason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["no-anchors", "too-generic", "scope-empty", "scope-invalid"],
    },
    retrievalIntent: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "project-metadata",
        "repository-overview",
        "targeted-code-search",
        "diagnostic-search",
        "conversational-follow-up",
        "clarification-needed",
      ],
    },
    directEvidenceLookup: { type: "boolean", dataClass: "closed-enum", required: true },
    anchorCount: { type: "integer", dataClass: "count", required: true },
    plannedRingCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.clarification-needed.line"],
  releaseImpact: "patch",
});

const SEARCH_CONNECTED_CONTEXT_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.failed",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-orchestrator.createConnectedContextActivity.failed",
  fields: {
    scopeIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    queryIdentitySha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    activityDetailStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "unavailable"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["failed", "cancelled"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    retrievalPhase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "request-validation",
        "planning",
        "workspace-admission",
        "budget-evaluation",
        "workspace-detection",
        "ring-retrieval",
        "pack-assembly",
        "empty-pack-assembly",
        "directory-cleanup",
      ],
    },
    plannedRingCount: { type: "integer", dataClass: "count", required: true },
    structuralContextCount: { type: "integer", dataClass: "count", required: true },
    structuralCandidateInventoryBuildCount: { type: "integer", dataClass: "count", required: true },
    structuralCandidateFileCount: { type: "integer", dataClass: "count", required: true },
    structuralCandidateDirectoryCount: { type: "integer", dataClass: "count", required: true },
    structuralCodeIndexBuildCount: { type: "integer", dataClass: "count", required: true },
    structuralSymbolGraphBuildCount: { type: "integer", dataClass: "count", required: true },
    structuralImportGraphBuildCount: { type: "integer", dataClass: "count", required: true },
    structuralEndpointGraphBuildCount: { type: "integer", dataClass: "count", required: true },
    structuralFileSearchCount: { type: "integer", dataClass: "count", required: true },
    structuralTextSearchCount: { type: "integer", dataClass: "count", required: true },
    indexProviderStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["not-evaluated", "available", "unavailable"],
    },
    indexSearchMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "not-evaluated",
        "unused",
        "live-scan",
        "live-fallback",
        "persistent-cold",
        "persistent-warm",
        "persistent-reconciled",
        "request-local-cold",
        "request-local-warm",
        "request-local-reconciled",
      ],
    },
    indexLoadStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["not-attempted", "hit", "miss", "mixed", "failed"],
    },
    indexSaveStatus: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["not-attempted", "succeeded", "unfinished", "failed"],
    },
    indexIndexedRecords: { type: "integer", dataClass: "count", required: true },
    indexReusedRecords: { type: "integer", dataClass: "count", required: true },
    indexStaleRecords: { type: "integer", dataClass: "count", required: true },
    indexSearchCount: { type: "integer", dataClass: "count", required: true },
    indexReportCount: { type: "integer", dataClass: "count", required: true },
    indexFallbackSearchCount: { type: "integer", dataClass: "count", required: true },
    indexBypassedSearchCount: { type: "integer", dataClass: "count", required: true },
    indexLoadFailures: { type: "integer", dataClass: "count", required: true },
    indexSaveFailures: { type: "integer", dataClass: "count", required: true },
    workspaceIoReadDirCalls: { type: "integer", dataClass: "count", required: true },
    workspaceIoReadDirEntries: { type: "integer", dataClass: "count", required: true },
    workspaceIoStatCalls: { type: "integer", dataClass: "count", required: true },
    workspaceIoRealPathCalls: { type: "integer", dataClass: "count", required: true },
    workspaceIoExistsCalls: { type: "integer", dataClass: "count", required: true },
    workspaceIoContentReadCalls: { type: "integer", dataClass: "count", required: true },
    workspaceIoContentReadBytes: { type: "integer", dataClass: "count", required: true },
    directoryCleanupPendingCount: { type: "integer", dataClass: "count", required: false },
    secondaryFailureCount: { type: "integer", dataClass: "count", required: false },
    secondaryFailureKinds: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 16,
    },
    primaryFailureScopeDigest: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.failed.line"],
  releaseImpact: "patch",
});

// ─── Public types ─────────────────────────────────────────────────────────────

export interface GroundedAnswerOptions {
  /** The existing context-window owner decides whether this attempt must stay open. */
  readonly retryFollows?: ((error: unknown) => boolean) | undefined;
  /** Actual fitted source count, supplied by the existing hybrid prompt owner. */
  readonly sourceEvidenceCount?: number | undefined;
  readonly modelInputTokensMax?: number | undefined;
  readonly modelOutputTokensMax?: number | undefined;
  readonly answerOnlyContextAvailable?: boolean | undefined;
  readonly currentQuestion?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly deadlineAtMs?: number | undefined;
  readonly requiredEvidencePaths?: readonly string[] | undefined;
}

export interface GroundedAnswerer {
  readonly completedSynthesisCalls?: (() => number) | undefined;
  /** Actual factory dispatch slots, shared by synthesis, window retry and repair. */
  readonly remainingSynthesisCalls?: (() => number) | undefined;
  /** Drain charged failed-attempt usage once when the factory rejects without a result. */
  readonly pendingSynthesisUsage?: (() => GroundedAnswerResult["usage"]) | undefined;
  readonly takeFailedSynthesisUsage?: (() => GroundedAnswerResult["usage"]) | undefined;
  readonly reservedSynthesisOutputTokens?: (() => number) | undefined;
  /** The synthesis grant's logical output so far (`GroundedSynthesisCallBudget`). */
  readonly logicalSynthesisOutputTokens?: (() => number) | undefined;
  repair?(
    question: string,
    pack: ConnectedContextPack,
    original: string,
    options: GroundedAnswerOptions,
  ): Promise<GroundedAnswerPayload>;
  // The seam the route uses: production supplies a Model Gateway-backed answerer, while tests can
  // keep deterministic answerers.
  answer(
    question: string,
    pack: ConnectedContextPack,
    options?: GroundedAnswerOptions,
  ): Promise<GroundedAnswerPayload>;
}

export interface OrchestratorInput {
  readonly continuityReferentSource?: ContinuityReferentSource | undefined;
  readonly assistantReferents?: readonly SearchReference[] | undefined;
  readonly previousRetrievalIntent?: RetrievalIntent | undefined;
  readonly scope: SelectedScope;
  readonly query: RetrievalQuery;
  // The original query remains authoritative for every retrieval ring. Callers may supply a
  // separately assembled answer question (for example with governed memory context) so personal
  // context can inform generation without changing repository retrieval decisions.
  readonly answerQuestion?: string | undefined;
  /** Current user wording, before retrieval continuity or answer-only memory is appended. */
  readonly currentQuestion?: string | undefined;
  readonly answerOnlyContextAvailable?: boolean | undefined;
  readonly workspaceRoot: string;
  // Request-scoped filesystem authority for the exact canonical root. Ordinary callers omit it;
  // managed-task callers receive it only after the lifecycle owner has re-proved the persisted
  // instance and paired app session. It is never serialized into evidence or wire payloads.
  readonly workspaceFs?: WorkspaceFs | undefined;
  readonly budget?: ExplorationBudget;
}

export interface OrchestratorDeps {
  readonly ownAssessmentPolicy?: OwnAssessmentPolicy | undefined;
  readonly declarationVerificationSignal?: AbortSignal | undefined;
  readonly repoSemanticSearchProviderFor?: GroundedSemanticProviderFactory | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly worktreeGitRunner?: GitProcessRunner | undefined;
  readonly worktreeRecencySnapshot?: WorktreeRecencySnapshot | undefined;
  readonly followUpConfigurationDisposition?: FollowUpConfiguration["disposition"] | undefined;
  readonly reliableCitationBehaviour?: GroundedCitationBehaviour | undefined;
  readonly observeCitationBehaviour?: ((behaviour: GroundedCitationBehaviour) => void) | undefined;
  /** The Chat tool turn the answer came from; a sent change makes the answer a report. */
  readonly toolTurn?: { readonly reportsToolAction: boolean } | undefined;
  readonly answerer: GroundedAnswerer;
  /** Told once a search returned its pack, before any answer is written. */
  readonly onRetrieved?: ((pack: ConnectedContextPack) => void) | undefined;
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal | undefined;
  // Activity evidence for the retrieval-only operation. Production resolves the shared process
  // sink; tests may inject a buffer without replacing the process-wide logger.
  readonly activityLog?: ServerLogSink | undefined;
  // Optional injected port for tests; production uses the realpath-contained node adapter.
  readonly fs?: WorkspaceFs;
  // Optional injected detector for tests so memFs fixtures don't need full WorkspaceInfo wiring.
  readonly detectWorkspace?: (root: string, fs: WorkspaceFs) => WorkspaceInfo;
  // #4098: the Chat content policy of this retrieval. `preserve` (the deployment opt-out alone)
  // lets the evidence lane read the connected folder's authorized content unmasked; absent keeps
  // the default projection.
  readonly contentRedaction?: ContentRedactionPolicy | undefined;
  // #4098: the configured secret literals a preserving read still removes; read per call, so a
  // rotated secret applies to the next read.
  readonly contentSecrets?: (() => readonly string[]) | undefined;
  // Called after a ready plan exists and before any workspace detection or repository IO starts.
  readonly recordPlan?: (plan: ExplorationPlan) => void;
  // Ephemeral #183 context-pack cache for one connected scope/session.
  readonly microIndex?: MicroIndex;
  readonly contextPackReranker?: RerankerSeam | undefined;
  readonly repoSemanticSearchProvider?: SemanticSearchProvider | undefined;
  readonly gitFileHistoryEvidence?: GitFileHistoryEvidenceProvider | undefined;
  // ADR-0173 D5 — the request-scoped correlation id, already carried this far for the Gateway
  // answerer. Threaded on to the git-history evidence provider so a git read that silently emptied
  // this ask's history ring is joinable to the ask itself in `server.log` (AGENTS.md §8 Rule 1).
  //
  // REQUIRED, not optional-with-a-fallback. Three production paths reach retrieval — single-folder,
  // multi-source and hybrid — and each builds this object by hand. Two of them shipped without the
  // id and stamped every git-history failure `UNKNOWN_CORRELATION_ID`, which type-checked perfectly
  // because the field was optional. `undefined` is still an accepted VALUE (a caller genuinely
  // without a request id says so explicitly, and the provider falls back at the emitting site);
  // what the compiler now refuses is a call site that never considered it.
  readonly correlationId: string | undefined;
  // Optional context profile (ADR-0055 D1, PR4-W1). When absent (legacy callers, multi-source and
  // hybrid paths in W1), the diagnostics observer is NOT invoked and the assembled pack is
  // byte-identical to today. When present, the observer attaches ContextAssemblyDiagnostics-derived
  // ContextBudget to pack.diagnostics.contextBudget? — an additive field no prompt builder reads.
  readonly contextProfile?: ContextProfile | undefined;
  // Issue #1736 — optional production index provider. Uncapped searches keep live discovery
  // authoritative while completed query matches may reuse the existing bounded index.
  readonly workspaceIndexForRoot?:
    ((workspaceRoot: string) => WorkspaceIndex | undefined) | undefined;
  readonly semanticSearchProvider?: SemanticSearchProvider | undefined;
  // Knowledge M1.2 (#2563) — optional injected entailment stage. When present AND a compatible judge
  // model is configured, the model's cited claims are judged for SUPPORT (not just membership) after
  // answering, and any unsupported-claim / entailment-unavailable markers are appended to the pack's
  // uncertainty. Absent (the default, and every legacy caller/test) ⇒ byte-identical to today.
  readonly entailmentStage?: EntailmentStage | undefined;
}

export interface OrchestratorOutput extends GroundedAnswerEvidenceDeclaration {
  readonly completedSynthesisCallCount?: number | undefined;
  readonly followUp?: FollowUpObservation | undefined;
  readonly citationRepairDisposition?: CitationRepairDisposition | undefined;
  readonly sentEvidencePacks?: readonly ConnectedContextPack[] | undefined;
  readonly filesInPrompt?: number | undefined;
  readonly insufficiencyObservation?: GroundedAnswerResult["insufficiencyObservation"];
  readonly pack: ConnectedContextPack;
  readonly assistantContent: string;
  readonly elapsedMs: number;
  readonly plan?: ExplorationPlan;
  // GEN-AI-GROUNDING-002/-003 (RB-4): true when the folder path ABSTAINED because the assembled
  // pack carried no usable evidence. The model was NOT called; assistantContent is the deterministic
  // no-evidence answer. Callers must suppress citations and skip persisting grounded evidence.
  readonly noEvidence?: boolean;
  // Distinguishes a deterministic no-evidence abstention from an answer generated over explicit
  // answer-only context. Citation and entailment checks follow model invocation; evidence
  // persistence follows source availability.
  readonly modelInvoked?: boolean;
  // The share the answer's sent prompt took, for the context meter. Counts only.
  readonly promptContext?: GroundedPromptContextWire | undefined;
}

// Epic #532 — retrieval-only output. The multi-source (1+N) path runs retrieval per connected
// source, then answers ONCE over the merged packs, so it needs the pack without a per-scope
// answer. `elapsedMs` here is retrieval-only wall time (no model call), distinct from
// OrchestratorOutput.elapsedMs which also includes the answer.
export interface RetrievalOnlyOutput {
  readonly declarationScopeIndexFor?:
    ((paths: readonly string[]) => ReadonlyMap<string, "unread-in-scope">) | undefined;
  readonly pack: ConnectedContextPack;
  readonly elapsedMs: number;
  readonly plan: ExplorationPlan;
}

// Raised when the planner asks for clarification (no anchors, too-generic prompt, etc.). The
// route maps this to a 400 BAD_REQUEST via clarificationUserMessage below; the Error message
// itself keeps the stable machine-ish form for logs and tests.
export class ClarificationNeededError extends Error {
  public constructor(public readonly clarification: ClarificationPrompt) {
    super(`clarification needed: ${clarification.reason}`);
    this.name = "ClarificationNeededError";
  }
}

// Release 0.2.0 — user-facing mapping for a planner clarification. The raw reason string
// ("clarification needed: too-generic") told the user nothing actionable; the HTTP message now
// says what the planner needs and folds in the planner's own suggested questions. Static text
// plus planner-built suggestions only — no user/file content, so nothing to redact.
function clarificationIntro(reason: ClarificationReason): string {
  if (reason === "scope-empty") return "Die verbundene Quelle enthält nichts Durchsuchbares.";
  if (reason === "scope-invalid") return "Die verbundene Quelle konnte nicht durchsucht werden.";
  return "Keiko braucht mehr Kontext, um die verbundenen Quellen gezielt zu durchsuchen.";
}

export function clarificationUserMessage(error: ClarificationNeededError): string {
  const { reason, suggestedQuestions } = error.clarification;
  const intro = clarificationIntro(reason);
  const anchorHint =
    reason === "no-anchors" || reason === "too-generic"
      ? " Nenne eine konkrete Datei, einen Identifier, eine Fehlermeldung oder eine exakte Phrase."
      : "";
  const examples = suggestedQuestions.slice(0, 2);
  const quotedExamples = examples.map((q) => `"${q}"`).join(" oder ");
  const exampleText = examples.length > 0 ? ` Zum Beispiel: ${quotedExamples}` : "";
  return `${intro}${anchorHint}${exampleText}`;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

type SemanticProviderDisposition =
  "not-evaluated" | "unavailable" | "suppressed" | "not-used" | "used" | "rejected";
type OverviewListingFallback =
  "not-evaluated" | "not-needed" | "used" | "skipped-budget" | "skipped-stopped";
interface SourceDecisionObservation {
  overviewListingFallback: OverviewListingFallback;
  semanticProviderDisposition: SemanticProviderDisposition;
  semanticProviderCallCount: number;
  semanticRejectedAtomCount: number;
  primaryContentPathCount: number;
  sourceDescriptorPathCount: number;
  namedDirectoryFocus?: NamedDirectoryFocusObservation | undefined;
}

function emptySourceDecision(disposition: SemanticProviderDisposition): SourceDecisionObservation {
  return {
    overviewListingFallback: "not-evaluated",
    semanticProviderDisposition: disposition,
    semanticProviderCallCount: 0,
    semanticRejectedAtomCount: 0,
    primaryContentPathCount: 0,
    sourceDescriptorPathCount: 0,
  };
}

interface SearchInputs {
  readonly reservedRingSearchCalls?: number | undefined;
  readonly endpointPreferredSourcePaths?: readonly string[] | undefined;
  readonly admittedPaths?: readonly string[] | undefined;
  readonly rejectedPaths?: readonly string[] | undefined;
  readonly repoSemanticSearchProviderFor?:
    ((grant: SemanticRefreshUsageGrant) => SemanticSearchProvider | undefined) | undefined;
  readonly resolveRepoSemanticSearchProvider?:
    (() => SemanticSearchProvider | undefined) | undefined;
  readonly recentPaths?: readonly string[] | undefined;
  readonly observeSourceDecision: (observation: SourceDecisionObservation) => void;
  readonly discoverDefinitions: (
    governor: GovernorState,
    evidence: RingEvidenceAccumulator,
  ) => Promise<DefinitionDiscoveryExecution>;
  readonly scopeContextBytesMax: number;
  readonly observeScopeContext?: ((observation: ScopeContextObservation) => void) | undefined;
  readonly tryReserveAdditionalSearchCall?: (() => boolean) | undefined;
  readonly hasGitMetadata: boolean;
  readonly searchScope: SearchScope;
  readonly query: RetrievalQuery;
  readonly targetDecision: QueryTargetDecision;
  readonly anchors: readonly SearchAnchor[];
  readonly retrievalIntent: Exclude<RetrievalIntent, "conversational-follow-up">;
  readonly fs: WorkspaceFs;
  readonly nowMs: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly workspaceIndex?: WorkspaceIndex | undefined;
  readonly workspaceIndexActivity: WorkspaceIndexActivity;
  readonly repoSemanticSearchProvider?: SemanticSearchProvider | undefined;
  readonly gitFileHistoryEvidence: GitFileHistoryEvidenceProvider;
  readonly correlationId?: string | undefined;
  readonly structuralContexts: StructuralRequestContextPool;
  readonly deadlineAtMs: number;
}

interface StructuralRequestContextPoolDiagnostics extends StructuralRequestContextDiagnostics {
  readonly contextCount: number;
}

interface StructuralRequestContextPool {
  readonly preferCodeIntelligenceSources: (paths: readonly string[]) => void;
  readonly forLimits: (limits: SearchLimits) => StructuralAdapterRequestContext;
  readonly diagnostics: () => StructuralRequestContextPoolDiagnostics;
}

type WorkspaceIndexProviderStatus = "not-evaluated" | "available" | "unavailable";
type WorkspaceIndexSearchMode =
  | "not-evaluated"
  | "unused"
  | "live-scan"
  | "live-fallback"
  | "persistent-cold"
  | "persistent-warm"
  | "persistent-reconciled"
  | "request-local-cold"
  | "request-local-warm"
  | "request-local-reconciled";
type WorkspaceIndexLoadStatus = "not-attempted" | "hit" | "miss" | "mixed" | "failed";
type WorkspaceIndexSaveStatus = "not-attempted" | "succeeded" | "unfinished" | "failed";

interface WorkspaceIndexActivityDiagnostics extends WorkspaceIndexPreparationReport {
  readonly citationDirectiveClauseCount: number;
  readonly providerStatus: WorkspaceIndexProviderStatus;
  readonly searchMode: WorkspaceIndexSearchMode;
  readonly loadStatus: WorkspaceIndexLoadStatus;
  readonly saveStatus: WorkspaceIndexSaveStatus;
  readonly searchCount: number;
  readonly reportCount: number;
  readonly fallbackSearchCount: number;
  readonly bypassedSearchCount: number;
  readonly loadAttempts: number;
  readonly loadHits: number;
  readonly loadMisses: number;
  readonly loadFailures: number;
  readonly saveAttempts: number;
  readonly saveSuccesses: number;
  readonly saveFailures: number;
}

interface MutableWorkspaceIndexActivityCounters {
  citationDirectiveClauseCount: number;
  discoveredEntries: number;
  retainedEntries: number;
  indexedRecords: number;
  reusedRecords: number;
  staleRecords: number;
  skippedEntries: number;
  deletedEntries: number;
  droppedRecords: number;
  searchCount: number;
  reportCount: number;
  fallbackSearchCount: number;
  bypassedSearchCount: number;
  loadAttempts: number;
  loadHits: number;
  loadMisses: number;
  loadFailures: number;
  saveAttempts: number;
  saveSuccesses: number;
  saveFailures: number;
}

interface WorkspaceIndexActivity {
  readonly workspaceIndex: WorkspaceIndex | undefined;
  readonly recordSearchResult: (result: SearchResult) => void;
  readonly diagnostics: () => WorkspaceIndexActivityDiagnostics;
}

interface WorkspaceIoActivityDiagnostics {
  readonly readDirCalls: number;
  readonly readDirEntries: number;
  readonly statCalls: number;
  readonly realPathCalls: number;
  readonly existsCalls: number;
  readonly contentReadCalls: number;
  readonly contentReadBytes: number;
}

type MutableWorkspaceIoActivityCounters = {
  -readonly [Key in keyof WorkspaceIoActivityDiagnostics]: WorkspaceIoActivityDiagnostics[Key];
};

interface WorkspaceIoActivity {
  readonly fs: WorkspaceFs;
  readonly diagnostics: () => WorkspaceIoActivityDiagnostics;
  readonly pendingCleanupCount: () => number;
  readonly directoryListings: RequestDirectoryListings;
}

function searchLimitsKey(limits: SearchLimits): string {
  return JSON.stringify([
    limits.maxFilesScanned,
    limits.maxMatchesReturned,
    limits.maxBytesPerFileScanned,
    limits.elapsedMsMax,
  ]);
}

function sumContextDiagnostics(
  contexts: readonly StructuralAdapterRequestContext[],
): StructuralRequestContextPoolDiagnostics {
  const values = contexts.map((context) => context.diagnostics());
  const sum = (key: keyof StructuralRequestContextDiagnostics): number =>
    values.reduce((total, value) => total + value[key], 0);
  return {
    contextCount: contexts.length,
    candidateInventoryBuildCount: sum("candidateInventoryBuildCount"),
    candidateFileCount: sum("candidateFileCount"),
    candidateDirectoryCount: sum("candidateDirectoryCount"),
    codeIndexBuildCount: sum("codeIndexBuildCount"),
    codeIndexSourceBudgetReachedCount: sum("codeIndexSourceBudgetReachedCount"),
    symbolGraphBuildCount: sum("symbolGraphBuildCount"),
    importGraphBuildCount: sum("importGraphBuildCount"),
    endpointGraphBuildCount: sum("endpointGraphBuildCount"),
    fileSearchCount: sum("fileSearchCount"),
    textSearchCount: sum("textSearchCount"),
  };
}

function emptyWorkspaceIndexActivityCounters(): MutableWorkspaceIndexActivityCounters {
  return {
    citationDirectiveClauseCount: 0,
    discoveredEntries: 0,
    retainedEntries: 0,
    indexedRecords: 0,
    reusedRecords: 0,
    staleRecords: 0,
    skippedEntries: 0,
    deletedEntries: 0,
    droppedRecords: 0,
    searchCount: 0,
    reportCount: 0,
    fallbackSearchCount: 0,
    bypassedSearchCount: 0,
    loadAttempts: 0,
    loadHits: 0,
    loadMisses: 0,
    loadFailures: 0,
    saveAttempts: 0,
    saveSuccesses: 0,
    saveFailures: 0,
  };
}

function stoppedBeforeWorkspaceScan(result: SearchResult): boolean {
  return (
    result.workspaceIndex === undefined &&
    result.filesScanned === 0 &&
    result.diagnostics === undefined &&
    result.coverage.filesDiscovered === 0 &&
    result.coverage.reasons.some((reason) => reason === "aborted" || reason === "timeout")
  );
}

function addWorkspaceIndexResult(
  counters: MutableWorkspaceIndexActivityCounters,
  result: SearchResult,
): void {
  counters.searchCount += 1;
  counters.citationDirectiveClauseCount += result.diagnostics?.citationDirectiveClauseCount ?? 0;
  const report = result.workspaceIndex;
  if (report === undefined) {
    if (stoppedBeforeWorkspaceScan(result)) return;
    if (result.coverage.limits.maxFilesScanned === null) counters.bypassedSearchCount += 1;
    else counters.fallbackSearchCount += 1;
    return;
  }
  counters.reportCount += 1;
  counters.discoveredEntries += report.discoveredEntries;
  counters.retainedEntries += report.retainedEntries;
  counters.indexedRecords += report.indexedRecords;
  counters.reusedRecords += report.reusedRecords;
  counters.staleRecords += report.staleRecords;
  counters.skippedEntries += report.skippedEntries;
  counters.deletedEntries += report.deletedEntries;
  counters.droppedRecords += report.droppedRecords;
}

function workspaceIndexPersistenceSucceeded(
  providerStatus: WorkspaceIndexProviderStatus,
  counters: MutableWorkspaceIndexActivityCounters,
): boolean {
  if (providerStatus !== "available") return false;
  return counters.loadHits > 0 || counters.saveSuccesses > 0;
}

function unindexedWorkspaceSearchMode(
  counters: MutableWorkspaceIndexActivityCounters,
): WorkspaceIndexSearchMode {
  if (counters.fallbackSearchCount > 0) return "live-fallback";
  return counters.bypassedSearchCount > 0 ? "live-scan" : "unused";
}

function failedUnusedWorkspaceIndex(counters: MutableWorkspaceIndexActivityCounters): boolean {
  return (
    counters.loadFailures + counters.saveFailures > 0 &&
    counters.retainedEntries + counters.indexedRecords + counters.reusedRecords === 0
  );
}

function workspaceIndexSearchMode(
  providerStatus: WorkspaceIndexProviderStatus,
  counters: MutableWorkspaceIndexActivityCounters,
): WorkspaceIndexSearchMode {
  if (providerStatus === "not-evaluated") return "not-evaluated";
  if (counters.searchCount === 0) return "unused";
  if (counters.reportCount === 0) return unindexedWorkspaceSearchMode(counters);
  if (failedUnusedWorkspaceIndex(counters)) return "live-fallback";
  const reconciled = counters.staleRecords + counters.deletedEntries + counters.droppedRecords > 0;
  const persistent = workspaceIndexPersistenceSucceeded(providerStatus, counters);
  if (reconciled) return persistent ? "persistent-reconciled" : "request-local-reconciled";
  if (counters.reusedRecords > 0) return persistent ? "persistent-warm" : "request-local-warm";
  return persistent ? "persistent-cold" : "request-local-cold";
}

function workspaceIndexLoadStatus(
  counters: MutableWorkspaceIndexActivityCounters,
): WorkspaceIndexLoadStatus {
  if (counters.loadFailures > 0) return "failed";
  if (counters.loadHits > 0 && counters.loadMisses > 0) return "mixed";
  if (counters.loadHits > 0) return "hit";
  if (counters.loadMisses > 0) return "miss";
  return "not-attempted";
}

function workspaceIndexSaveStatus(
  counters: MutableWorkspaceIndexActivityCounters,
): WorkspaceIndexSaveStatus {
  if (counters.saveFailures > 0) return "failed";
  if (counters.saveSuccesses > 0) return "succeeded";
  return counters.saveAttempts > 0 ? "unfinished" : "not-attempted";
}

function workspaceIndexActivityDiagnostics(
  providerStatus: WorkspaceIndexProviderStatus,
  counters: MutableWorkspaceIndexActivityCounters,
): WorkspaceIndexActivityDiagnostics {
  return {
    providerStatus:
      counters.reportCount + counters.loadAttempts + counters.saveAttempts > 0
        ? providerStatus
        : "not-evaluated",
    searchMode: workspaceIndexSearchMode(providerStatus, counters),
    loadStatus: workspaceIndexLoadStatus(counters),
    saveStatus: workspaceIndexSaveStatus(counters),
    ...counters,
  };
}

function observedWorkspaceIndex(
  source: WorkspaceIndex,
  counters: MutableWorkspaceIndexActivityCounters,
): WorkspaceIndex {
  return {
    loadSnapshot: async (scopeKey, isActive): ReturnType<WorkspaceIndex["loadSnapshot"]> => {
      counters.loadAttempts += 1;
      try {
        const snapshot = await source.loadSnapshot(scopeKey, isActive);
        if (snapshot === undefined) counters.loadMisses += 1;
        else counters.loadHits += 1;
        return snapshot;
      } catch (error) {
        counters.loadFailures += 1;
        throw error;
      }
    },
    saveSnapshot: async (scopeKey, snapshot, isActive): Promise<void> => {
      counters.saveAttempts += 1;
      try {
        await source.saveSnapshot(scopeKey, snapshot, isActive);
        counters.saveSuccesses += 1;
      } catch (error) {
        counters.saveFailures += 1;
        throw error;
      }
    },
  };
}

function createWorkspaceIndexActivity(source: WorkspaceIndex | undefined): WorkspaceIndexActivity {
  const providerStatus = source === undefined ? "unavailable" : "available";
  const counters = emptyWorkspaceIndexActivityCounters();
  return {
    workspaceIndex: source === undefined ? undefined : observedWorkspaceIndex(source, counters),
    recordSearchResult: (result): void => {
      addWorkspaceIndexResult(counters, result);
    },
    diagnostics: (): WorkspaceIndexActivityDiagnostics =>
      workspaceIndexActivityDiagnostics(providerStatus, counters),
  };
}

function observedStructuralContext(
  context: StructuralAdapterRequestContext,
  activity: WorkspaceIndexActivity,
): StructuralAdapterRequestContext {
  return {
    assertGraphBinding: context.assertGraphBinding.bind(context),
    candidatePaths: context.candidatePaths.bind(context),
    skippedSymbolicLinks: context.skippedSymbolicLinks.bind(context),
    candidateLimitReached: context.candidateLimitReached.bind(context),
    codeIntelligenceIndex: context.codeIntelligenceIndex.bind(context),
    isCodeIntelligenceSourceCurrent: context.isCodeIntelligenceSourceCurrent.bind(context),
    symbolGraph: context.symbolGraph.bind(context),
    importGraph: context.importGraph.bind(context),
    endpointContractGraph: context.endpointContractGraph.bind(context),
    findFiles: context.findFiles.bind(context),
    findFilesBatch: context.findFilesBatch.bind(context),
    searchText: async (
      query,
      limits,
      deps,
    ): ReturnType<StructuralAdapterRequestContext["searchText"]> => {
      const result = await context.searchText(query, limits, deps);
      activity.recordSearchResult(result);
      return result;
    },
    diagnostics: context.diagnostics.bind(context),
  };
}

function createStructuralRequestContextPool(
  scope: SearchScope,
  fs: WorkspaceFs,
  nowMs: () => number,
  deadlineAtMs: number,
  workspaceIndexActivity: WorkspaceIndexActivity,
  signal?: AbortSignal,
  isCandidateAllowed?: (scopePath: string) => boolean,
): StructuralRequestContextPool {
  const contexts = new Map<string, StructuralAdapterRequestContext>();
  const preferredSourcePaths: string[] = [];
  return {
    preferCodeIntelligenceSources: (paths): void => {
      for (const path of paths) {
        if (!preferredSourcePaths.includes(path)) preferredSourcePaths.push(path);
      }
    },
    forLimits: (limits): StructuralAdapterRequestContext => {
      const key = searchLimitsKey(limits);
      const existing = contexts.get(key);
      if (existing !== undefined) return existing;
      const created = observedStructuralContext(
        createStructuralAdapterRequestContext(scope, limits, fs, {
          preferredCodeIntelligenceSourcePaths: preferredSourcePaths,
          nowMs,
          deadlineAtMs,
          ...(signal === undefined ? {} : { signal }),
          ...(isCandidateAllowed === undefined ? {} : { isCandidateAllowed }),
        }),
        workspaceIndexActivity,
      );
      contexts.set(key, created);
      return created;
    },
    diagnostics: (): StructuralRequestContextPoolDiagnostics =>
      sumContextDiagnostics([...contexts.values()]),
  };
}

interface RingResult {
  readonly contextualFallbackCandidates?: readonly ContextualFallbackCandidate[] | undefined;
  readonly knownFitFileBytes?: ReadonlyMap<string, number> | undefined;
  readonly focusDocumentPaths?: readonly string[] | undefined;
  readonly endpointContentIdentities?: readonly ContentEvidenceIdentity[];
  readonly primaryContentIdentities?: readonly ContentEvidenceIdentity[];
  readonly atoms: readonly EvidenceAtom[];
  readonly omitted: readonly OmittedContextEntry[];
  readonly uncertainty: readonly UncertaintyMarker[];
  readonly usage: ExplorationUsage;
  // Explainable-ranking diagnostics from the lexical ring's candidate ordering (M2). Only the
  // lexical ring populates this; structural/git rings leave it undefined.
  readonly diagnostics?: ContextPackDiagnostics | undefined;
}

// Maps the workspace-layer SearchDiagnostics.rankedCandidates onto the contract pack-diagnostics
// shape. Structurally identical (path/bucket/score/ecosystem/signals) but mapped explicitly so the
// workspace and contracts types stay decoupled. Coverage may still be present when ranking is absent.
function toPackDiagnostics(result: Awaited<ReturnType<typeof searchText>>): ContextPackDiagnostics {
  const diagnostics = result.diagnostics;
  const coverage = (result as { readonly coverage?: ContextCoverageDiagnostics }).coverage;
  const coverageDiagnostics = coverage === undefined ? {} : { coverage };
  if (diagnostics === undefined) {
    return {
      rankedCandidates: [],
      ...coverageDiagnostics,
    };
  }
  return {
    rankedCandidates: diagnostics.rankedCandidates.map((entry) => ({
      scopePath: entry.scopePath,
      bucket: entry.bucket,
      score: entry.score,
      ecosystem: entry.ecosystem,
      signals: entry.signals.map((signal) => ({ name: signal.name, value: signal.value })),
    })),
    ...coverageDiagnostics,
  };
}

function onlyRetainedMatchesLimited(coverage: ContextCoverageDiagnostics): boolean {
  return (
    coverage.reasons.length === 1 &&
    coverage.reasons[0] === "match-cap" &&
    coverage.filesScanned === coverage.filesAfterPolicy &&
    coverage.depthPrunedByDiscovery === 0 &&
    coverage.maxFilesPrunedByDiscovery === 0
  );
}

function discoveryCoverageMarker(
  subject: string,
  coverage: ContextCoverageDiagnostics,
  details: string,
  nowMs: number,
): UncertaintyMarker {
  const retainedMatchesLimited = onlyRetainedMatchesLimited(coverage);
  return {
    kind: retainedMatchesLimited ? "budget-clipped" : "scope-incomplete",
    claim: retainedMatchesLimited
      ? `${subject}: all eligible files were searched; additional matching results were omitted from retained evidence (${details}); missing retained evidence does not prove a file or fact absent`
      : `${subject} coverage was incomplete (${details}); relevant files may be missing from the context pack`,
    impactedAtomIds: [],
    emittedAtMs: nowMs,
  };
}

// A locked or protected entry was skipped, never read; the answer names it as an explicit gap
// (#4434). The count is added only when present so ordinary coverage markers stay unchanged.
function discoveryDropCoverageDetail(coverage: ContextCoverageDiagnostics): readonly string[] {
  return [
    ...positiveCoverageDetail(
      "locked or protected entries",
      coverage.unavailableEntriesByDiscovery,
    ),
    // Skipped links, unreadable and oversized directories are named the same way (#4431).
    ...positiveCoverageDetail("skipped links", coverage.skippedSymbolicLinksByDiscovery),
    ...positiveCoverageDetail("unreadable directories", coverage.unavailableDirectoriesByDiscovery),
    ...positiveCoverageDetail("oversized directories", coverage.oversizedDirectoriesByDiscovery),
  ];
}

function positiveCoverageDetail(label: string, count: number | undefined): readonly string[] {
  return count !== undefined && count > 0 ? [`${label} ${String(count)}`] : [];
}

// Windows system entries ($Recycle.Bin, desktop.ini, ...) are pruned by policy, never read (#4437).
function systemNoiseCoverageDetail(coverage: ContextCoverageDiagnostics): readonly string[] {
  const count = coverage.systemNoisePrunedByDiscovery ?? 0;
  return count > 0 ? [`system entries pruned ${String(count)}`] : [];
}

function coverageUncertainty(
  result: Awaited<ReturnType<typeof searchText>>,
  nowMs: number,
): readonly UncertaintyMarker[] {
  const coverage = result.coverage;
  if (!coverage.incomplete) {
    return [];
  }
  const diagnostics = result.diagnostics;
  const details =
    diagnostics === undefined
      ? `scanned ${String(coverage.filesScanned)} file(s), reasons ${coverage.reasons.join(", ")}`
      : [
          `reasons ${coverage.reasons.join(", ")}`,
          `discovered ${String(coverage.filesDiscovered)} file(s)`,
          `kept ${String(coverage.filesAfterPolicy)} after policy`,
          `scanned ${String(coverage.filesScanned)}`,
          `oversized-prefix ${String(coverage.oversizedFilesScanned ?? 0)}`,
          `low-value-rescue-discovered ${String(coverage.lowValueRescueFilesDiscovered ?? 0)}`,
          `low-value-rescue-scanned ${String(coverage.lowValueRescueFilesScanned ?? 0)}`,
          `ignored ${String(coverage.ignoredByDiscovery)}`,
          `denied ${String(coverage.deniedByDiscovery)}`,
          `unrepresentable entries ${String(coverage.unrepresentablePathsByDiscovery ?? 0)}`,
          ...discoveryDropCoverageDetail(coverage),
          ...systemNoiseCoverageDetail(coverage),
          `depth-pruned ${String(coverage.depthPrunedByDiscovery)}`,
          `max-files-pruned ${String(coverage.maxFilesPrunedByDiscovery)}`,
        ].join(", ");
  return [discoveryCoverageMarker("repository search", coverage, details, nowMs)];
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CancelledError("grounded repository request cancelled");
  }
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function usageDelta(overrides: Partial<ExplorationUsage> = {}): ExplorationUsage {
  return {
    searchCalls: 0,
    filesRead: 0,
    excerptBytes: 0,
    modelInputTokens: 0,
    modelOutputTokens: 0,
    elapsedMs: 0,
    rerankCalls: 0,
    ...overrides,
  };
}

function clampUsageToBudget(usage: ExplorationUsage, budget: ExplorationBudget): ExplorationUsage {
  return {
    searchCalls: Math.min(usage.searchCalls, budget.searchCallsMax),
    filesRead: Math.min(usage.filesRead, budget.filesReadMax ?? Number.POSITIVE_INFINITY),
    excerptBytes: Math.min(usage.excerptBytes, budget.excerptBytesMax),
    modelInputTokens: Math.min(usage.modelInputTokens, budget.modelInputTokensMax),
    modelOutputTokens: Math.min(usage.modelOutputTokens, budget.modelOutputTokensMax),
    elapsedMs: Math.min(usage.elapsedMs, budget.elapsedMsMax ?? Number.POSITIVE_INFINITY),
    rerankCalls: Math.min(usage.rerankCalls, budget.rerankCallsMax),
  };
}

function budgetClipped(stopReason: string, nowMs: number): UncertaintyMarker {
  return {
    kind: "budget-clipped",
    claim: `repository exploration stopped: ${stopReason}`,
    impactedAtomIds: [],
    emittedAtMs: nowMs,
  };
}

function answerBudgetClipped(dimensions: readonly string[], nowMs: number): UncertaintyMarker {
  return {
    kind: "budget-clipped",
    claim: `grounded answer exceeded budget: ${dimensions.join(", ")}`,
    impactedAtomIds: [],
    emittedAtMs: nowMs,
  };
}

// Delegates to the shared marker factory so all three grounding topologies emit byte-identical
// no-evidence claims (KEIKO-0196). This used to be a hand-copied duplicate of the same literal,
// which is why grounded-faithfulness.ts's noEvidenceMarker had zero production call sites.
function noEvidence(nowMs: number): UncertaintyMarker {
  return noEvidenceMarker(nowMs);
}

function toolUnavailable(claim: string, nowMs: number): UncertaintyMarker {
  return {
    kind: "tool-unavailable",
    claim,
    impactedAtomIds: [],
    emittedAtMs: nowMs,
  };
}

function readBudgetStopReason(budget: ExplorationBudget): string | undefined {
  const exhausted = [
    ...(budget.filesReadMax !== null && budget.filesReadMax <= 0 ? ["filesRead"] : []),
    ...(budget.excerptBytesMax <= 0 ? ["excerptBytes"] : []),
  ];
  if (exhausted.length === 0) {
    return undefined;
  }
  return `budget-exhausted on ${exhausted.join(", ")}`;
}

function omittedFromSearchCandidates(
  candidates: readonly CandidateFile[],
  nowMs: number,
): readonly OmittedContextEntry[] {
  const omitted: OmittedContextEntry[] = [];
  for (const candidate of candidates) {
    if (candidate.omitted === undefined) {
      continue;
    }
    if (!isValidScopePath(candidate.scopePath, { mustBeRelative: true })) {
      continue;
    }
    omitted.push({
      scopePath: candidate.scopePath,
      reason: candidate.omitted,
      omittedAtMs: nowMs,
    });
  }
  return omitted;
}

function safeAdapterName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned.length === 0 ? "structural-adapter" : cleaned;
}

function structuralCoverageMarker(
  coverage: StructuralCoverageDiagnostics,
  nowMs: number,
): UncertaintyMarker | undefined {
  const partiallyIndexed = coverage.filesPartiallyIndexed ?? 0;
  if (
    coverage.filesSkipped <= 0 &&
    partiallyIndexed <= 0 &&
    coverage.candidateLimitReached !== true
  ) {
    return undefined;
  }
  const safeName = safeAdapterName(coverage.name);
  return {
    kind: "scope-incomplete",
    claim:
      `structural adapter coverage was incomplete: ${safeName} indexed ` +
      `${String(coverage.filesIndexed)} file(s), skipped ${String(
        coverage.filesSkipped,
      )} file(s), partially indexed ${String(
        partiallyIndexed,
      )} file(s), candidate limit reached=${String(
        coverage.candidateLimitReached === true,
      )}; structural edges may be missing from the context pack`,
    impactedAtomIds: [],
    emittedAtMs: nowMs,
  };
}

function adapterDiagnostics(
  result: {
    readonly unavailable: readonly string[];
    readonly errored: readonly { readonly name: string }[];
    readonly coverage?: readonly StructuralCoverageDiagnostics[] | undefined;
  },
  nowMs: number,
): readonly UncertaintyMarker[] {
  const markers: UncertaintyMarker[] = [];
  const seen = new Set<string>();
  for (const name of result.unavailable) {
    const safeName = safeAdapterName(name);
    if (seen.has(`unavailable:${safeName}`)) {
      continue;
    }
    seen.add(`unavailable:${safeName}`);
    markers.push(toolUnavailable(`structural adapter unavailable: ${safeName}`, nowMs));
  }
  for (const error of result.errored) {
    const safeName = safeAdapterName(error.name);
    if (seen.has(`errored:${safeName}`)) {
      continue;
    }
    seen.add(`errored:${safeName}`);
    markers.push(toolUnavailable(`structural adapter failed safely: ${safeName}`, nowMs));
  }
  for (const coverage of result.coverage ?? []) {
    const marker = structuralCoverageMarker(coverage, nowMs);
    if (marker === undefined) continue;
    const key = `${marker.kind}:${marker.claim}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    markers.push(marker);
  }
  return markers;
}

function dedupeUncertainty(markers: readonly UncertaintyMarker[]): readonly UncertaintyMarker[] {
  const seen = new Set<string>();
  const out: UncertaintyMarker[] = [];
  for (const marker of markers) {
    const key = `${marker.kind}:${marker.claim}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(marker);
  }
  return out;
}

function suppressGitMetadataAdapterDiagnostics(
  markers: readonly UncertaintyMarker[],
  gitFileAtomCount: number,
): readonly UncertaintyMarker[] {
  if (gitFileAtomCount === 0) {
    return markers;
  }
  return markers.filter((marker) => !marker.claim.includes("git-history"));
}

function anchorKindForTerm(
  term: string,
  anchors: readonly SearchAnchor[],
): SearchAnchor["kind"] | undefined {
  return anchors.find((anchor) => anchor.term === term)?.kind;
}

function looksPathAnchor(term: string): boolean {
  return term.includes("/") || /\.[a-z0-9]+$/i.test(term);
}

function queryForStructuralAnchor(
  term: string,
  kind: SearchAnchor["kind"] | undefined,
  base: RetrievalQuery,
): RetrievalQuery {
  return {
    ...base,
    kind:
      kind === "identifier" || (!looksPathAnchor(term) && kind !== "path")
        ? "exact-symbol"
        : "natural-language",
    text: term,
  };
}

function structuralQueriesForRing(
  ring: RetrievalRing,
  inputs: SearchInputs,
): readonly RetrievalQuery[] {
  if (queryTargetsRouteImplementation(inputs.query.text)) {
    return [inputs.query];
  }
  const queries: RetrievalQuery[] = [];
  const seen = new Set<string>();
  for (const term of ring.anchorTerms) {
    const anchorKind = anchorKindForTerm(term, inputs.anchors);
    if (anchorKind !== "path" && anchorKind !== "identifier" && anchorKind !== "quoted") {
      continue;
    }
    const sourceTerm = inputs.anchors.find((anchor) => anchor.term === term)?.sourceTerm ?? term;
    const query = queryForStructuralAnchor(sourceTerm, anchorKind, inputs.query);
    const key = `${query.kind}:${query.text}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    queries.push(query);
  }
  return queries.length === 0 ? [inputs.query] : queries;
}

const MAX_STRUCTURAL_FOLLOW_UP_QUERIES = 6;

function plannedSearchCallsForRing(ring: RetrievalRing, inputs: SearchInputs): number {
  if (ring.kind !== "structural") return 1;
  const followUpCount = queryTargetsRouteImplementation(inputs.query.text)
    ? 0
    : MAX_STRUCTURAL_FOLLOW_UP_QUERIES;
  return structuralQueriesForRing(ring, inputs).length + followUpCount;
}

function mergeAtomsByStableId(
  results: readonly RunRingStructuralResult[],
  cap: number,
): readonly EvidenceAtom[] {
  const atoms: EvidenceAtom[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    for (const atom of result.atoms) {
      if (atoms.length >= cap) {
        return atoms;
      }
      if (seen.has(atom.stableId)) {
        continue;
      }
      seen.add(atom.stableId);
      atoms.push(atom);
    }
  }
  return atoms;
}

function isGitMetadataPath(scopePath: string): boolean {
  return scopePath === ".git" || scopePath.startsWith(".git/");
}

function isRankableFileAtom(
  atom: EvidenceAtom,
  inputs: SearchInputs,
  existsCache: FileExistenceCache,
): boolean {
  return (
    isValidScopePath(atom.scopePath, { mustBeRelative: true }) &&
    !isGitMetadataPath(atom.scopePath) &&
    !isDenied(atom.scopePath) &&
    fileExistsInSearchScope(inputs.searchScope, inputs.fs, atom.scopePath, existsCache)
  );
}

interface RunRingStructuralResult {
  readonly atoms: readonly EvidenceAtom[];
  readonly unavailable: readonly string[];
  readonly errored: readonly { readonly name: string }[];
  readonly coverage: readonly StructuralCoverageDiagnostics[];
  readonly elapsedMs: number;
}

function structuralFollowUpQueries(
  atoms: readonly EvidenceAtom[],
  base: RetrievalQuery,
): readonly RetrievalQuery[] {
  const queries: RetrievalQuery[] = [];
  const seen = new Set<string>([`${base.kind}:${base.text}`]);
  const push = (text: string | undefined, kind: SearchAnchor["kind"]): void => {
    const clean = text?.trim();
    if (
      clean === undefined ||
      clean.length === 0 ||
      queries.length >= MAX_STRUCTURAL_FOLLOW_UP_QUERIES
    ) {
      return;
    }
    const query = queryForStructuralAnchor(clean, kind, base);
    const key = `${query.kind}:${query.text}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    queries.push(query);
  };
  for (const atom of atoms) {
    const edge = atom.edge;
    if (edge === undefined) {
      continue;
    }
    push(edge.target.scopePath, "path");
    push(edge.target.symbol, "identifier");
    push(edge.source.scopePath, "path");
    push(edge.source.symbol, "identifier");
    if (queries.length >= MAX_STRUCTURAL_FOLLOW_UP_QUERIES) {
      break;
    }
  }
  return queries;
}

function structuralEdgeTargetAtoms(
  atoms: readonly EvidenceAtom[],
  inputs: SearchInputs,
): readonly EvidenceAtom[] {
  const out: EvidenceAtom[] = [];
  const seen = new Set<string>();
  const existsCache = createFileExistenceCache();
  const fs = cancellationGuardedWorkspaceFs(inputs.fs, inputs.signal);
  for (const atom of atoms) {
    throwIfCancelled(inputs.signal);
    if (inputs.nowMs() >= inputs.deadlineAtMs) break;
    const edge = atom.edge;
    if (edge === undefined) continue;
    const target = edge.target;
    if (
      target.scopePath === atom.scopePath ||
      !isValidScopePath(target.scopePath, { mustBeRelative: true }) ||
      isDenied(target.scopePath) ||
      !fileExistsInSearchScope(inputs.searchScope, fs, target.scopePath, existsCache)
    ) {
      continue;
    }
    const stableId = evidenceAtomStableId({
      scopeId: inputs.searchScope.scopeId,
      scopePath: target.scopePath,
      lineRange: target.lineRange,
      edge,
      provenanceKind: "structural",
      provenanceTool: "structural-edge-target",
      queryFingerprint: atom.provenance.queryFingerprint,
    });
    if (seen.has(stableId)) {
      continue;
    }
    seen.add(stableId);
    out.push(structuralEdgeTargetAtom(atom, edge, stableId, inputs.nowMs));
  }
  return out;
}

function structuralEdgeTargetAtom(
  atom: EvidenceAtom,
  edge: NonNullable<EvidenceAtom["edge"]>,
  stableId: string,
  nowMs: () => number,
): EvidenceAtom {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId,
    scopePath: edge.target.scopePath,
    lineRange: edge.target.lineRange,
    score: Math.max(0, Math.min(1, atom.score * 0.96)),
    provenance: {
      kind: "structural",
      tool: "structural-edge-target",
      queryFingerprint: atom.provenance.queryFingerprint,
    },
    edge,
    redactionState: "redacted",
    emittedAtMs: nowMs(),
    ledgerRef: undefined,
  };
}

function dedupeAtoms(atoms: readonly EvidenceAtom[], cap: number): readonly EvidenceAtom[] {
  const out: EvidenceAtom[] = [];
  const seen = new Set<string>();
  for (const atom of atoms) {
    if (out.length >= cap) {
      break;
    }
    if (seen.has(atom.stableId)) {
      continue;
    }
    seen.add(atom.stableId);
    out.push(atom);
  }
  return out;
}

type NonLexicalRing = Omit<RetrievalRing, "kind"> & {
  readonly kind: "structural" | "git-history";
};

function primaryLexicalAnchors(
  query: RetrievalQuery,
  anchors: readonly SearchAnchor[],
  retrievalIntent: RetrievalIntent,
  decision = resolveQueryTargetDecision(query, anchors),
): readonly SearchAnchor[] {
  if (query.kind !== "natural-language" || retrievalIntent === "repository-overview") return [];
  if (
    decision.kind === "contextual" &&
    (retrievalIntent === "diagnostic-search" ||
      requiresRelationshipOrHistoryRings(query) ||
      anchors.some(
        (anchor) =>
          anchor.kind === "path" ||
          (anchor.kind === "identifier" && /(?:Test|Tests|Spec)$/iu.test(anchor.term)),
      ))
  )
    return [];
  const sourceTerms = originalQueryAnchorTerms(query);
  return decision.targets.filter(
    (anchor) => anchor.kind === "quoted" || sourceTerms.has(anchor.term),
  );
}

function originalQueryAnchorTerms(query: RetrievalQuery): ReadonlySet<string> {
  const originalText = query.text.toLowerCase();
  const words = query.text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.$-]+/u)
    .map(trimAnchorEdgeDots);
  // Preserve punctuation inside code quotes only when it occurs in the original text. Canonical
  // technical routing aliases cannot create an exact literal absent from the human's query.
  const original = extractAnchors({ text: query.text, maxAnchors: query.text.length }).anchors;
  return new Set([
    ...words,
    ...original
      .filter((anchor) => anchor.kind === "identifier" && originalText.includes(anchor.term))
      .map((anchor) => anchor.term),
  ]);
}

function trimAnchorEdgeDots(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === ".") start += 1;
  while (start < end && value[end - 1] === ".") end -= 1;
  return value.slice(start, end);
}

function lexicalSourceSpellings(
  query: RetrievalQuery,
  anchors: readonly SearchAnchor[],
): readonly string[] {
  if (!query.caseSensitive || query.kind !== "natural-language") {
    return anchors.map((anchor) => anchor.term);
  }
  const selected = new Set(anchors.map((anchor) => anchor.term));
  return extractAnchors({
    text: query.text,
    maxAnchors: query.text.length,
    caseSensitive: true,
  })
    .anchors.filter((anchor) => selected.has(anchor.term.toLowerCase()))
    .map((anchor) => anchor.term);
}

function anchoredLexicalTargets(inputs: SearchInputs): readonly string[] {
  const anchors = primaryLexicalAnchors(
    inputs.query,
    inputs.anchors,
    inputs.retrievalIntent,
    inputs.targetDecision,
  );
  return lexicalSourceSpellings(inputs.query, anchors);
}

function lexicalDefinitionSymbol(inputs: SearchInputs): string | undefined {
  const symbol = inputs.targetDecision.definitionSymbol;
  if (symbol === undefined || !inputs.query.caseSensitive) return symbol;
  const spellings = lexicalSourceSpellings(
    inputs.query,
    inputs.targetDecision.targets.filter((anchor) => anchor.term === symbol),
  );
  return spellings.length === 1 ? spellings[0] : undefined;
}

function primaryContentPaths(rings: RingRunSummary): ReadonlySet<string> {
  // Capture provenance directly at the lexical producer, before later augmentation adds atoms.
  return certifiedContentPaths(rings.atoms, rings.primaryContentIdentities ?? []);
}

function certifiedLexicalContent(
  result: SearchResult,
  inputs: SearchInputs,
): readonly ContentEvidenceIdentity[] {
  const literal =
    !requiresRelationshipOrHistoryRings(inputs.query) &&
    (anchoredLexicalTargets(inputs).length > 0 ||
      inputs.targetDecision.definitionSymbol !== undefined ||
      inputs.query.kind === "exact-symbol");
  return result.atoms
    .filter(
      (atom) =>
        (((literal || atom.metrics?.sourceDescriptorMatch === true) &&
          atom.provenance.kind === "lexical-search" &&
          atom.provenance.tool === "repo.searchText") ||
          (atom.provenance.kind === "file-listing" && atom.provenance.tool === "repo.findFiles")) &&
        atom.lineRange !== undefined,
    )
    .map((atom) => ({
      stableId: atom.stableId,
      queryFingerprint: atom.provenance.queryFingerprint,
    }));
}

function endpointLexicalContent(
  result: SearchResult,
  inputs: SearchInputs,
): readonly ContentEvidenceIdentity[] {
  if (!queryTargetsRouteImplementation(inputs.query.text)) return [];
  const ranked = new Set(
    (result.diagnostics?.rankedCandidates ?? [])
      .filter((candidate) => candidate.bucket === "source")
      .map((candidate) => candidate.scopePath),
  );
  const identities: ContentEvidenceIdentity[] = [];
  for (const atom of result.atoms) {
    if (
      atom.provenance.kind !== "lexical-search" ||
      atom.provenance.tool !== "repo.searchText" ||
      atom.lineRange === undefined ||
      !ranked.delete(atom.scopePath)
    )
      continue;
    identities.push({
      stableId: atom.stableId,
      queryFingerprint: atom.provenance.queryFingerprint,
    });
    if (ranked.size === 0) break;
  }
  return identities;
}

function primaryRankingAnchors(
  input: OrchestratorInput,
  plan: ExplorationPlan,
): readonly SearchAnchor[] {
  const anchors = [
    ...new Map(
      [...planSearchAnchors(plan), ...(plan.targetDecision?.targets ?? [])].map((anchor) => [
        `${anchor.kind}:${anchor.term}`,
        anchor,
      ]),
    ).values(),
  ];
  const targets = new Set(
    primaryLexicalAnchors(input.query, anchors, plan.retrievalIntent, plan.targetDecision).map(
      (anchor) => anchor.term,
    ),
  );
  return targets.size === 0 || requiresRelationshipOrHistoryRings(input.query)
    ? anchors
    : anchors.filter(
        (anchor) =>
          targets.has(anchor.term) || anchor.kind !== "literal" || !/^\d+$/u.test(anchor.term),
      );
}

function effectiveRetrievalIntent(
  plan: ExplorationPlan,
): Exclude<RetrievalIntent, "conversational-follow-up"> {
  const intent = plan.effectiveRetrievalIntent ?? plan.retrievalIntent;
  return intent === "conversational-follow-up" ? "targeted-code-search" : intent;
}

function planSearchAnchors(plan: ExplorationPlan): readonly SearchAnchor[] {
  return [...plan.anchors, ...searchReferenceAnchors(plan.references ?? [])];
}

function semanticProviderAllowed(inputs: SearchInputs): boolean {
  if (inputs.targetDecision.kind === "contextual") return true;
  if (
    inputs.targetDecision.kind === "literal-search" ||
    inputs.targetDecision.definitionSymbol !== undefined ||
    isDirectEvidenceLookup(inputs.query, inputs.anchors, inputs.targetDecision)
  )
    return false;
  return !inputs.targetDecision.targets.some((anchor) => anchor.kind === "quoted");
}

function lexicalSemanticProvider(inputs: SearchInputs): SemanticSearchProvider | undefined {
  if (!semanticProviderAllowed(inputs)) return undefined;
  return inputs.resolveRepoSemanticSearchProvider === undefined
    ? inputs.repoSemanticSearchProvider
    : inputs.resolveRepoSemanticSearchProvider();
}

function lexicalSearchOptions(inputs: SearchInputs): {
  fs: WorkspaceFs;
  nowMs: () => number;
  deadlineAtMs: number;
  candidatePathGlobs?: NonNullable<Parameters<typeof searchText>[3]>["candidatePathGlobs"];
  searchHints: {
    retrievalIntent: Exclude<RetrievalIntent, "conversational-follow-up">;
    allowSourceInspection: boolean;
    recentPaths?: readonly string[] | undefined;
  };
  signal?: AbortSignal;
} {
  const rejectedPaths = inputs.rejectedPaths;
  return {
    fs: inputs.fs,
    nowMs: inputs.nowMs,
    deadlineAtMs: inputs.deadlineAtMs,
    ...(rejectedPaths === undefined || rejectedPaths.length === 0
      ? {}
      : { candidatePathGlobs: { include: [], exclude: [], excludeLiteralPaths: rejectedPaths } }),
    searchHints: {
      retrievalIntent: inputs.retrievalIntent,
      allowSourceInspection: true,
      recentPaths: inputs.recentPaths,
    },
    ...(inputs.signal === undefined ? {} : { signal: inputs.signal }),
  };
}

interface ContextSearchResult extends SearchResult {
  readonly sourceDecision?: SourceDecisionObservation | undefined;
  readonly knownFitFileBytes?: ReadonlyMap<string, number> | undefined;
  readonly focusDocumentPaths?: readonly string[] | undefined;
}

function lexicalQuery(
  inputs: SearchInputs,
  terms: readonly string[],
  symbol: string | undefined,
): RetrievalQuery {
  if (symbol !== undefined) return { ...inputs.query, kind: "exact-symbol", text: symbol };
  return {
    ...inputs.query,
    text:
      terms.length === 0 || inputs.targetDecision.kind === "contextual"
        ? lexicalQuestionText(inputs)
        : terms.join(" "),
  };
}

function lexicalQuestionText(inputs: SearchInputs): string {
  const query = inputs.query;
  if (query.kind !== "natural-language") return query.text;
  const channels = extractRetrievalChannels(query.text, 8);
  if (!channels.stackTraceDetected) return query.text;
  // A source-only diagnostic paste has no independent prose. Only freshly admitted references
  // may supply its lexical query; a raw-frame fallback would restore external runtime noise.
  return channels.questionText.trim().length > 0
    ? channels.questionText
    : (inputs.admittedPaths ?? []).join(" ");
}

function observedLexicalSemanticProvider(
  inputs: SearchInputs,
  observation: SourceDecisionObservation,
): SemanticSearchProvider | undefined {
  const provider = lexicalSemanticProvider(inputs);
  if (provider === undefined) {
    observation.semanticProviderDisposition = semanticProviderUnavailable(inputs)
      ? "unavailable"
      : "suppressed";
    return undefined;
  }
  return {
    name: provider.name,
    search: (request): ReturnType<SemanticSearchProvider["search"]> => {
      observation.semanticProviderDisposition = "used";
      observation.semanticProviderCallCount += 1;
      return provider.search(request);
    },
  };
}

async function searchLexicalTerms(
  ring: RetrievalRing,
  inputs: SearchInputs,
): Promise<ContextSearchResult> {
  const options = lexicalSearchOptions(inputs);
  const definitionSymbol = lexicalDefinitionSymbol(inputs);
  const terms = definitionSymbol === undefined ? anchoredLexicalTargets(inputs) : [];
  const query = lexicalQuery(inputs, terms, definitionSymbol);
  const sourceDecision = emptySourceDecision("not-used");
  const semanticSearchProvider = observedLexicalSemanticProvider(inputs, sourceDecision);
  const context = knownFitContextFor(inputs);
  const result = await searchText(inputs.searchScope, query, ring.searchLimits, {
    ...options,
    ...(context === undefined ? {} : { onEligibleTextFile: context.observe }),
    ...(inputs.workspaceIndex === undefined ? {} : { workspaceIndex: inputs.workspaceIndex }),
    ...(terms.length === 0 ? {} : { queryInterpretation: { kind: "literal" as const, terms } }),
    ...(semanticSearchProvider === undefined ? {} : { semanticSearchProvider }),
  });
  const readable = allowsReadableScopeContext(result.coverage);
  recordScopeContextObservation(inputs, context, readable);
  if (context === undefined || !readable) return { ...result, sourceDecision };
  return {
    ...result,
    sourceDecision,
    knownFitFileBytes: context.fileBytes(),
    atoms: [...result.atoms, ...context.atoms()],
  };
}

function allowsReadableScopeContext(coverage: SearchResult["coverage"]): boolean {
  // Read failures leave these observed files individually verified. Keep that bounded readable
  // subset while preserving incomplete coverage; interrupted traversal cannot qualify it.
  return (
    !coverage.incomplete ||
    (coverage.reasons.length > 0 &&
      coverage.reasons.every((reason) => reason === "io-error" || reason === "match-cap"))
  );
}

function recordScopeContextObservation(
  inputs: SearchInputs,
  context: KnownFitScopeContext | undefined,
  readable: boolean,
): void {
  const observation =
    context?.observation() ?? gateRefusedScopeContext(inputs.scopeContextBytesMax);
  inputs.observeScopeContext?.({
    ...observation,
    ...(!readable && context !== undefined && observation.state !== "overflow"
      ? { state: "incomplete-traversal", retainedFileCount: 0 }
      : {}),
  });
}

function gateRefusedScopeContext(capacityBytes: number): ScopeContextObservation {
  return {
    state: "gate-refused",
    observedFileCount: 0,
    retainedFileCount: 0,
    chargedBytes: 0,
    capacityBytes,
  };
}

function isKnownFitSourceAnchor(anchor: SearchAnchor): boolean {
  if (anchor.kind === "path" || anchor.kind === "quoted") return true;
  if (anchor.kind !== "identifier") return false;
  if (anchor.weight >= 0.9) return true;
  const intent = classifyRetrievalIntent(anchor.term);
  if (
    intent.intent === "project-metadata" &&
    intent.normalizedTerms.includes(anchor.term.toLowerCase())
  )
    return false;
  return true;
}

function hasKnownFitSourceTarget(inputs: SearchInputs): boolean {
  if (inputs.anchors.some((anchor) => anchor.kind === "path")) return true;
  if (inputs.targetDecision.definitionRequested && inputs.targetDecision.kind !== "contextual")
    return true;
  // Preserve source spelling: plain technical routing hints are not independently selected
  // source symbols. Explicit paths, quotes and typed identifiers still refuse folder enrichment.
  const requested = extractAnchors({
    text: inputs.query.text,
    maxAnchors: inputs.query.text.length,
    caseSensitive: true,
  });
  return requested.anchors.some((anchor) => {
    if (anchor.kind !== "identifier" || anchor.weight >= 0.9 || /\s/u.test(anchor.term))
      return isKnownFitSourceAnchor(anchor);
    // Definition-pattern captures can be ordinary prose, not original technical selectors.
    const original = extractAnchors({ text: anchor.term, maxAnchors: 1 }).anchors[0];
    return original !== undefined && isKnownFitSourceAnchor(original);
  });
}

function knownFitContextFor(inputs: SearchInputs): KnownFitScopeContext | undefined {
  return inputs.query.kind === "natural-language" &&
    inputs.targetDecision.kind !== "literal-search" &&
    inputs.retrievalIntent !== "diagnostic-search" &&
    !hasKnownFitSourceTarget(inputs)
    ? new KnownFitScopeContext(
        inputs.scopeContextBytesMax,
        inputs.searchScope.scopeId,
        projectMetadataQueryFingerprint(inputs.query),
        inputs.nowMs(),
      )
    : undefined;
}

async function lexicalRingSearch(
  ring: RetrievalRing,
  inputs: SearchInputs,
): Promise<ContextSearchResult> {
  const result = await searchLexicalTerms(ring, inputs);
  const decision = result.sourceDecision ?? emptySourceDecision("not-evaluated");
  decision.overviewListingFallback = overviewListingDecision(result, inputs);
  if (decision.overviewListingFallback !== "used")
    return withNamedDirectoryFocus(ring, inputs, { ...result, sourceDecision: decision });
  const listing = await findFiles(
    inputs.searchScope,
    { ...inputs.query, kind: "file-pattern", text: "**/*" },
    ring.searchLimits,
    lexicalSearchOptions(inputs),
  );
  return withNamedDirectoryFocus(ring, inputs, {
    ...mergeOverviewListing(result, listing),
    sourceDecision: decision,
  });
}

interface NamedDirectoryFocusRequest {
  readonly match?: NamedDirectoryMatch | undefined;
  readonly candidatePaths: readonly string[];
  readonly observation?: NamedDirectoryFocusObservation | undefined;
}

function namedDirectoryFocusRequested(inputs: SearchInputs, result: ContextSearchResult): boolean {
  return (
    inputs.query.kind === "natural-language" &&
    inputs.targetDecision.kind !== "literal-search" &&
    inputs.retrievalIntent !== "diagnostic-search" &&
    (result.knownFitFileBytes?.size ?? 0) === 0 &&
    namedDirectoryTerms(inputs.query.text).length > 0
  );
}

function namedDirectoryFocusRequest(
  ring: RetrievalRing,
  inputs: SearchInputs,
  result: ContextSearchResult,
): NamedDirectoryFocusRequest {
  if (!namedDirectoryFocusRequested(inputs, result))
    return { candidatePaths: [], observation: emptyNamedDirectoryFocus("not-requested") };
  const candidatePaths = inputs.structuralContexts.forLimits(ring.searchLimits).candidatePaths();
  const match = namedScopeDirectories(
    inputs.query.text,
    candidatePaths,
    inputs.searchScope.relativePaths,
  );
  const refused = (state: NamedDirectoryFocusState): NamedDirectoryFocusRequest => ({
    candidatePaths,
    observation: emptyNamedDirectoryFocus(state, match),
  });
  if (match.directories.length === 0) return refused("no-match");
  throwIfCancelled(inputs.signal);
  if (inputs.nowMs() >= inputs.deadlineAtMs) return refused("skipped-stopped");
  if (inputs.tryReserveAdditionalSearchCall?.() !== true) return refused("skipped-budget");
  return { match, candidatePaths };
}

// #4429: a question naming a subfolder reads that subtree; ordinary evidence stays unchanged.
async function withNamedDirectoryFocus(
  ring: RetrievalRing,
  inputs: SearchInputs,
  result: ContextSearchResult & { readonly sourceDecision: SourceDecisionObservation },
): Promise<ContextSearchResult> {
  const request = namedDirectoryFocusRequest(ring, inputs, result);
  if (request.match === undefined) {
    if (request.observation?.state !== "not-requested")
      result.sourceDecision.namedDirectoryFocus = request.observation;
    return result;
  }
  const focus = await scanNamedDirectories(ring, inputs, request.match, request.candidatePaths);
  result.sourceDecision.namedDirectoryFocus = focus.observation;
  if (focus.atoms.length === 0 && focus.documents.length === 0) return result;
  return {
    ...result,
    atoms: [...result.atoms, ...focus.atoms],
    knownFitFileBytes: new Map([...(result.knownFitFileBytes ?? []), ...focus.fileBytes]),
    focusDocumentPaths: focus.documents,
  };
}

interface NamedDirectoryFocusScan {
  readonly atoms: readonly EvidenceAtom[];
  readonly fileBytes: ReadonlyMap<string, number>;
  readonly documents: readonly string[];
  readonly observation: NamedDirectoryFocusObservation;
}

async function scanNamedDirectories(
  ring: RetrievalRing,
  inputs: SearchInputs,
  match: NamedDirectoryMatch,
  candidatePaths: readonly string[],
): Promise<NamedDirectoryFocusScan> {
  const collector = new FocusDescriptorCollector(match.directories);
  const scan = await searchText(
    { ...inputs.searchScope, relativePaths: match.directories },
    inputs.query,
    ring.searchLimits,
    { ...lexicalSearchOptions(inputs), onEligibleTextFile: collector.observe },
  );
  const readable = allowsReadableScopeContext(scan.coverage);
  const documents = readable
    ? focusDocumentPaths(candidatePaths, match.directories, isExtractableConnectedDocumentPath)
    : [];
  const retention = retainFocusFiles(
    readable ? collector.descriptors() : [],
    inputs.scopeContextBytesMax,
    {
      scopeId: inputs.searchScope.scopeId,
      queryFingerprint: projectMetadataQueryFingerprint(inputs.query),
      emittedAtMs: inputs.nowMs(),
    },
  );
  const state = namedDirectoryFocusState(readable, retention, documents, collector);
  return {
    atoms: retention.atoms,
    fileBytes: retention.fileBytes,
    documents,
    observation: {
      ...emptyNamedDirectoryFocus(state, match),
      candidateFileCount: candidatePaths.filter((path) =>
        isWithinDirectories(path, match.directories),
      ).length,
      observedFileCount: collector.observedCount(),
      retainedFileCount: retention.atoms.length,
      documentCount: documents.length,
      chargedBytes: retention.chargedBytes,
    },
  };
}

function namedDirectoryFocusState(
  readable: boolean,
  retention: FocusRetention,
  documents: readonly string[],
  collector: FocusDescriptorCollector,
): NamedDirectoryFocusState {
  if (!readable) return "incomplete-traversal";
  if (retention.atoms.length === 0 && documents.length === 0) return "empty";
  return retention.droppedFileCount > 0 ||
    collector.observedCount() >= NAMED_DIRECTORY_FOCUS_MAX_OBSERVED_FILES
    ? "partial"
    : "applied";
}

function overviewListingDecision(
  result: ContextSearchResult,
  inputs: SearchInputs,
): OverviewListingFallback {
  if (inputs.retrievalIntent !== "repository-overview" || result.atoms.length > 0)
    return "not-needed";
  throwIfCancelled(inputs.signal);
  if (
    inputs.nowMs() >= inputs.deadlineAtMs ||
    result.coverage.reasons.some((reason) => reason === "timeout" || reason === "aborted")
  )
    return "skipped-stopped";
  return inputs.tryReserveAdditionalSearchCall?.() === true ? "used" : "skipped-budget";
}

function withoutNamedSemanticSubstitution(
  result: ContextSearchResult,
  inputs: SearchInputs,
): ContextSearchResult {
  if (
    inputs.targetDecision.kind === "contextual" ||
    requiresRelationshipOrHistoryRings(inputs.query) ||
    anchoredLexicalTargets(inputs).length === 0 ||
    certifiedLexicalContent(result, inputs).length > 0 ||
    result.atoms.length === 0
  )
    return result;
  if (result.sourceDecision !== undefined) {
    const rejected = result.atoms.filter((atom) =>
      atom.provenance.tool.startsWith("repo.semanticSearch:"),
    ).length;
    result.sourceDecision.semanticRejectedAtomCount += rejected;
    if (rejected > 0) result.sourceDecision.semanticProviderDisposition = "rejected";
  }
  // An approximate concept match cannot stand in for a missing named literal. Corpus failures
  // and result truncation remain intact; only the unrelated semantic replacement is rejected.
  return {
    ...result,
    atoms: [],
    candidates: result.candidates.filter((candidate) => candidate.omitted !== undefined),
    diagnostics:
      result.diagnostics === undefined
        ? undefined
        : { ...result.diagnostics, rankedCandidates: [] },
    coverage: { ...result.coverage, matchesReturned: 0 },
  };
}

async function runLexicalRing(ring: RetrievalRing, inputs: SearchInputs): Promise<RingResult> {
  if (lexicalQuestionText(inputs).trim().length === 0) {
    inputs.observeSourceDecision(emptySourceDecision("suppressed"));
    return { atoms: [], omitted: [], uncertainty: [], usage: usageDelta({ elapsedMs: 0 }) };
  }
  const result = withoutNamedSemanticSubstitution(await lexicalRingSearch(ring, inputs), inputs);
  const diagnostics = toPackDiagnostics(result);
  const primaryContentIdentities = certifiedLexicalContent(result, inputs);
  const endpointContentIdentities = endpointLexicalContent(result, inputs);
  const sourceDecision = result.sourceDecision ?? emptySourceDecision("not-evaluated");
  sourceDecision.primaryContentPathCount = certifiedContentPaths(
    result.atoms,
    primaryContentIdentities,
  ).size;
  sourceDecision.sourceDescriptorPathCount = certifiedSourceDescriptorPaths(
    result.atoms,
    primaryContentIdentities,
  ).size;
  inputs.observeSourceDecision(sourceDecision);
  inputs.workspaceIndexActivity.recordSearchResult(result);
  // Lexical scanning is transient: each candidate file is read to match lines, then discarded.
  // It does NOT consume the excerpt budget; excerpt reads are charged later by the assembler.
  return {
    knownFitFileBytes: result.knownFitFileBytes,
    focusDocumentPaths: result.focusDocumentPaths,
    contextualFallbackCandidates:
      inputs.query.kind === "natural-language" && inputs.targetDecision.kind === "contextual"
        ? captureContextualFallbackCandidates(result.atoms, diagnostics)
        : [],
    atoms: result.atoms,
    endpointContentIdentities,
    primaryContentIdentities,
    omitted: omittedFromSearchCandidates(result.candidates, inputs.nowMs()),
    uncertainty: [
      ...coverageUncertainty(result, inputs.nowMs()),
      ...missingPrimaryContextMarker(result, inputs),
      ...(sourceDecision.overviewListingFallback === "skipped-budget"
        ? [budgetClipped("budget-exhausted on searchCalls", inputs.nowMs())]
        : []),
    ],
    usage: usageDelta({ elapsedMs: result.elapsedMs }),
    diagnostics,
  };
}

function missingPrimaryContextMarker(
  result: ContextSearchResult,
  inputs: SearchInputs,
): readonly UncertaintyMarker[] {
  if (
    inputs.targetDecision.kind !== "contextual" ||
    anchoredLexicalTargets(inputs).length === 0 ||
    !result.atoms.some((atom) => atom.provenance.tool.startsWith("repo.semanticSearch:")) ||
    result.atoms.some(
      (atom) => atom.provenance.tool === "repo.searchText" && atom.lineRange !== undefined,
    )
  )
    return [];
  return [
    {
      kind: "low-confidence",
      claim:
        "No verified exact content match for the requested target; retained semantic evidence provides related context only.",
      impactedAtomIds: [],
      emittedAtMs: inputs.nowMs(),
    },
  ];
}

function registryForRing(ring: NonLexicalRing): StructuralAdapterRegistry {
  // Keep the planner's ring split authoritative: the structural ring should only run the
  // structural adapters, while the git-history ring should only run the repo-level history
  // adapter. Reusing the full default registry for both rings duplicates atoms and inflates
  // downstream ranking signals whenever a workspace-root query plans both rings.
  return ring.kind === "structural"
    ? {
        adapters: [
          testSourcePairingAdapter,
          symbolGraphAdapter,
          importGraphAdapter,
          endpointContractAdapter,
          ...createEcosystemStructureAdapters(),
        ],
      }
    : { adapters: [gitHistoryAdapter] };
}

async function runAdapterQueries(
  registry: StructuralAdapterRegistry,
  ring: NonLexicalRing,
  queries: readonly RetrievalQuery[],
  inputs: SearchInputs,
  requestContext: StructuralAdapterRequestContext | undefined,
): Promise<readonly RunRingStructuralResult[]> {
  if (inputs.nowMs() >= inputs.deadlineAtMs) return [];
  const controller = new AbortController();
  const signal = parallelStageSignal(controller, inputs.signal);
  const pending = queries.map((query) =>
    runStructuralAdapters(registry, inputs.searchScope, query, ring.searchLimits, inputs.fs, {
      nowMs: inputs.nowMs,
      deadlineAtMs: inputs.deadlineAtMs,
      signal,
      endpointPreferredSourcePaths: inputs.endpointPreferredSourcePaths,
      ...(requestContext === undefined ? {} : { requestContext }),
    }),
  );
  return settleParallelStage(Promise.all(pending), pending, controller);
}

function parallelStageSignal(
  controller: AbortController,
  parent: AbortSignal | undefined,
): AbortSignal {
  return parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal]);
}

async function settleParallelStage<T>(
  result: Promise<T>,
  pending: readonly Promise<unknown>[],
  controller: AbortController,
): Promise<T> {
  try {
    return await result;
  } catch (error) {
    // Cancel stage siblings without aborting the caller's authority. Wait for admitted resources
    // to close before exposing the original failure or allowing a retry to start another walk.
    controller.abort();
    await Promise.allSettled(pending);
    throw error;
  }
}

interface AdmittedStructuralQueries {
  readonly queries: readonly RetrievalQuery[];
  readonly clipped: boolean;
}

export function admitStructuralQueries(
  planned: readonly RetrievalQuery[],
  remaining: number,
): AdmittedStructuralQueries {
  const queries = planned.slice(0, Math.max(0, remaining));
  return { queries, clipped: queries.length < planned.length };
}

interface NonLexicalAdapterBatch {
  readonly results: readonly RunRingStructuralResult[];
  readonly searchesClipped: boolean;
}

async function runNonLexicalAdapters(
  ring: NonLexicalRing,
  inputs: SearchInputs,
): Promise<NonLexicalAdapterBatch> {
  const registry = registryForRing(ring);
  const plannedQueries =
    ring.kind === "structural" ? structuralQueriesForRing(ring, inputs) : [inputs.query];
  const reserved = inputs.reservedRingSearchCalls ?? 0;
  const admitted = admitStructuralQueries(plannedQueries, reserved);
  const queries = admitted.queries;
  const requestContext =
    ring.kind === "structural" ? inputs.structuralContexts.forLimits(ring.searchLimits) : undefined;
  const results = await runAdapterQueries(registry, ring, queries, inputs, requestContext);
  const followUpQueries =
    ring.kind === "structural" &&
    inputs.nowMs() < inputs.deadlineAtMs &&
    !queryTargetsRouteImplementation(inputs.query.text)
      ? structuralFollowUpQueries(
          mergeAtomsByStableId(results, ring.searchLimits.maxMatchesReturned),
          inputs.query,
        )
      : [];
  const followUp = admitStructuralQueries(followUpQueries, reserved - queries.length);
  const followUpResults = await runAdapterQueries(
    registry,
    ring,
    followUp.queries,
    inputs,
    requestContext,
  );
  return {
    results: [...results, ...followUpResults],
    searchesClipped: admitted.clipped || followUp.clipped,
  };
}

async function gitFileAtomsForRing(
  ring: NonLexicalRing,
  inputs: SearchInputs,
  cap: number,
): Promise<{ readonly atoms: readonly EvidenceAtom[]; readonly elapsedMs: number }> {
  if (ring.kind !== "git-history" || inputs.nowMs() >= inputs.deadlineAtMs) {
    return { atoms: [], elapsedMs: 0 };
  }
  const startedAtMs = inputs.nowMs();
  let atoms: readonly EvidenceAtom[];
  try {
    atoms = await raceAbortDeadline(
      ({ signal }) =>
        inputs.gitFileHistoryEvidence({
          searchScope: inputs.searchScope,
          query: inputs.query,
          fs: inputs.fs,
          nowMs: inputs.nowMs,
          signal,
          maxFiles: cap,
          correlationId: inputs.correlationId,
          deadlineAtMs: inputs.deadlineAtMs,
        }),
      {
        deadlineAtMs: inputs.deadlineAtMs,
        nowMs: inputs.nowMs,
        ...(inputs.signal === undefined ? {} : { signal: inputs.signal }),
      },
    );
  } catch (error) {
    if (!(error instanceof AbortDeadlineRaceError)) throw error;
    if (error.reason === "aborted") {
      throw new CancelledError("grounded repository request cancelled");
    }
    atoms = [];
  }
  return { atoms, elapsedMs: Math.max(0, inputs.nowMs() - startedAtMs) };
}

function nonLexicalAtoms(
  ring: NonLexicalRing,
  merged: readonly EvidenceAtom[],
  gitAtoms: readonly EvidenceAtom[],
  inputs: SearchInputs,
  cap: number,
): readonly EvidenceAtom[] {
  if (ring.kind === "structural") {
    return dedupeAtoms([...merged, ...structuralEdgeTargetAtoms(merged, inputs)], cap);
  }
  const existsCache = createFileExistenceCache();
  const guardedInputs = {
    ...inputs,
    fs: cancellationGuardedWorkspaceFs(inputs.fs, inputs.signal),
  };
  return dedupeAtoms(
    [...merged, ...gitAtoms].filter((atom) => {
      throwIfCancelled(inputs.signal);
      return (
        inputs.nowMs() < inputs.deadlineAtMs && isRankableFileAtom(atom, guardedInputs, existsCache)
      );
    }),
    cap,
  );
}

async function runNonLexicalRing(ring: NonLexicalRing, inputs: SearchInputs): Promise<RingResult> {
  const startedAtMs = inputs.nowMs();
  const batch = await runNonLexicalAdapters(ring, inputs);
  const allResults = batch.results;
  const cap = Math.min(ring.searchLimits.maxMatchesReturned, inputs.query.maxResults);
  const merged = mergeAtomsByStableId(allResults, cap);
  const git = await gitFileAtomsForRing(ring, inputs, cap);
  const atoms = nonLexicalAtoms(ring, merged, git.atoms, inputs, cap);
  const adapterUncertainty = allResults.flatMap((result) =>
    adapterDiagnostics(result, inputs.nowMs()),
  );
  if (ring.kind === "structural" && batch.searchesClipped)
    adapterUncertainty.push(budgetClipped("budget-exhausted on searchCalls", inputs.nowMs()));
  const uncertainty = dedupeUncertainty(
    ring.kind === "git-history"
      ? suppressGitMetadataAdapterDiagnostics(adapterUncertainty, git.atoms.length)
      : adapterUncertainty,
  );
  return {
    atoms,
    omitted: [],
    uncertainty,
    // Adapters run concurrently: their duration sum would double-charge the same wall time.
    usage: usageDelta({ elapsedMs: Math.max(0, Math.floor(inputs.nowMs() - startedAtMs)) }),
  };
}

async function runRing(ring: RetrievalRing, inputs: SearchInputs): Promise<RingResult> {
  if (ring.kind === "lexical") {
    return runLexicalRing(ring, inputs);
  }
  return runNonLexicalRing(ring as NonLexicalRing, inputs);
}

type RingSkipReason =
  | "no-git-metadata"
  | "ordinary-document"
  | "literal-absence"
  | "complete-exact-lookup"
  | "verified-target-context"
  | "explicit-target-unavailable";
interface RingDecisionAudit {
  readonly executedRingKinds: RetrievalRing["kind"][];
  readonly skippedRingKinds: RetrievalRing["kind"][];
  readonly stoppedRingKinds: RetrievalRing["kind"][];
  readonly ringSkipReasons: RingSkipReason[];
  augmentationDisposition: "not-reached" | "used" | "skipped";
  augmentationSkipped: boolean;
  augmentationSkipReason?: RingSkipReason | "budget-exhausted";
}

interface RingRunSummary {
  readonly contextualDefinitionSeedCount?: number | undefined;
  readonly focusDocumentPaths?: readonly string[] | undefined;
  readonly contextualFallbackCandidates?: readonly ContextualFallbackCandidate[] | undefined;
  readonly routeCoverage?: RouteTraceCoverage | undefined;
  readonly explicitAdmission?: ExplicitPathAdmission;
  readonly referenceObservation?: DiagnosticReferenceObservation | undefined;
  readonly reusedEvidenceAtomCount?: number | undefined;
  readonly metadataRetention?: MetadataRetentionObservation | undefined;
  readonly symbolDiscovery?: SymbolDiscoveryResult | undefined;
  readonly verifiedDefinitionContext?: boolean | undefined;
  readonly knownFitFileBytes?: ReadonlyMap<string, number> | undefined;
  readonly decisions?: RingDecisionAudit | undefined;
  readonly endpointContentIdentities?: readonly ContentEvidenceIdentity[];
  readonly primaryContentIdentities?: readonly ContentEvidenceIdentity[];
  readonly atoms: readonly EvidenceAtom[];
  readonly omitted: readonly OmittedContextEntry[];
  readonly governor: GovernorState;
  readonly uncertainty: readonly UncertaintyMarker[];
  // Ranking diagnostics from the (first) lexical ring; undefined when no lexical ring ran (M2).
  readonly diagnostics?: ContextPackDiagnostics | undefined;
}

interface AugmentationBudgetResult {
  readonly governor: GovernorState;
  readonly marker?: UncertaintyMarker | undefined;
}

interface AugmentationBudgetMeter {
  readonly canContinue: () => boolean;
  readonly tryReserveSearchCall: () => boolean;
  readonly finish: (governor: GovernorState) => AugmentationBudgetResult;
}

function createAugmentationBudgetMeter(
  plan: ExplorationPlan,
  governor: GovernorState,
  nowMs: () => number,
  deadlineAtMs: number,
): AugmentationBudgetMeter {
  const startedAtMs = nowMs();
  let reservedSearchCalls = 0;
  let stopReason: string | undefined;
  const canContinue = (): boolean => {
    if (governor.status === "budget-exhausted") {
      stopReason ??= governor.stopReason ?? "budget exhausted";
      return false;
    }
    if (nowMs() < deadlineAtMs) return true;
    stopReason ??= "budget-exhausted on elapsedMs";
    return false;
  };
  const tryReserveSearchCall = (): boolean => {
    if (!canContinue()) return false;
    if (governor.usage.searchCalls + reservedSearchCalls >= plan.budget.searchCallsMax) {
      stopReason ??= "budget-exhausted on searchCalls";
      return false;
    }
    reservedSearchCalls += 1;
    return true;
  };
  return {
    canContinue,
    tryReserveSearchCall,
    finish: (current): AugmentationBudgetResult => {
      const endedAtMs = nowMs();
      if (endedAtMs >= deadlineAtMs) stopReason ??= "budget-exhausted on elapsedMs";
      const elapsedMs = Math.max(0, Math.floor(endedAtMs - startedAtMs));
      const charged = applyUsage(
        current,
        usageDelta({ searchCalls: reservedSearchCalls, elapsedMs }),
      );
      const reason = stopReason ?? charged.stopReason;
      return {
        governor: charged,
        ...(reason === undefined ? {} : { marker: budgetClipped(reason, endedAtMs) }),
      };
    },
  };
}

interface RingReservation {
  readonly governor: GovernorState;
  readonly marker?: UncertaintyMarker | undefined;
}

interface StoppedRingReservation {
  readonly governor: GovernorState;
  readonly marker: UncertaintyMarker;
}

function reserveRingSearchCalls(
  governor: GovernorState,
  ring: RetrievalRing,
  inputs: SearchInputs,
): RingReservation {
  const remaining = governor.plan.budget.searchCallsMax - governor.usage.searchCalls;
  if (remaining <= 0) {
    const reason = "budget-exhausted on searchCalls";
    return {
      governor: { ...governor, status: "budget-exhausted", stopReason: reason },
      marker: budgetClipped(reason, inputs.nowMs()),
    };
  }
  const reserved = applyUsage(
    governor,
    usageDelta({ searchCalls: Math.min(remaining, plannedSearchCallsForRing(ring, inputs)) }),
  );
  if (reserved.status !== "budget-exhausted") {
    return { governor: reserved };
  }
  return {
    governor: reserved,
    marker: budgetClipped(reserved.stopReason ?? "budget exhausted", inputs.nowMs()),
  };
}

function initialBlockedRingSummary(
  governor: GovernorState,
  inputs: SearchInputs,
): RingRunSummary | undefined {
  const reason = readBudgetStopReason(governor.plan.budget);
  if (reason === undefined) return undefined;
  return {
    atoms: [],
    omitted: [],
    governor: complete(governor),
    decisions: newRingDecisions(governor.plan.rings),
    uncertainty: [budgetClipped(reason, inputs.nowMs())],
  };
}

function elapsedDeadlineStop(
  governor: GovernorState,
  inputs: SearchInputs,
): StoppedRingReservation | undefined {
  if (inputs.nowMs() < inputs.deadlineAtMs) return undefined;
  const remainingElapsedMs = Math.max(
    0,
    (governor.plan.budget.elapsedMsMax ?? Number.POSITIVE_INFINITY) - governor.usage.elapsedMs,
  );
  return {
    governor: applyUsage(governor, usageDelta({ elapsedMs: remainingElapsedMs })),
    marker: budgetClipped("budget-exhausted on elapsedMs", inputs.nowMs()),
  };
}

function isCompleteExactLiteralLookup(
  query: RetrievalQuery,
  diagnostics: ContextPackDiagnostics | undefined,
  decision: QueryTargetDecision,
): boolean {
  const coverage = diagnostics?.coverage;
  return (
    decision.kind === "literal-search" &&
    coverage?.incomplete === false &&
    coverage.matchesReturned > 0 &&
    !requiresRelationshipOrHistoryRings(query) &&
    !requiresNamedDiscovery(decision)
  );
}

function isOrdinaryDocumentLookup(
  query: RetrievalQuery,
  hasGitMetadata: boolean,
  diagnostics: ContextPackDiagnostics | undefined,
): boolean {
  const candidates = diagnostics?.rankedCandidates ?? [];
  return (
    !hasGitMetadata &&
    !requiresRelationshipOrHistoryRings(query) &&
    candidates.length > 0 &&
    candidates.every((candidate) => isOrdinaryFolderDocumentPath(candidate.scopePath, false))
  );
}

function isOrdinaryLiteralAbsence(
  query: RetrievalQuery,
  hasGitMetadata: boolean,
  anchors: readonly SearchAnchor[],
  diagnostics: ContextPackDiagnostics | undefined,
): boolean {
  const coverage = diagnostics?.coverage;
  const literalTarget = anchors.some(
    (anchor) =>
      anchor.kind === "quoted" || (anchor.kind === "identifier" && anchor.term.includes("_")),
  );
  return (
    !hasGitMetadata &&
    literalTarget &&
    coverage?.incomplete === false &&
    coverage.matchesReturned === 0 &&
    !requiresRelationshipOrHistoryRings(query) &&
    directDefinitionSymbol(query, anchors) === undefined
  );
}

function lookupAugmentationSkipReason(
  query: RetrievalQuery,
  anchors: readonly SearchAnchor[],
  hasGitMetadata: boolean,
  diagnostics: ContextPackDiagnostics | undefined,
  decision: QueryTargetDecision,
): RingSkipReason | undefined {
  if (decision.kind === "contextual") return undefined;
  if (isCompleteExactLiteralLookup(query, diagnostics, decision)) return "complete-exact-lookup";
  if (isOrdinaryDocumentLookup(query, hasGitMetadata, diagnostics)) return "ordinary-document";
  if (isOrdinaryLiteralAbsence(query, hasGitMetadata, anchors, diagnostics))
    return "literal-absence";
  return undefined;
}

function optionalRingSkipReason(
  ring: RetrievalRing,
  inputs: SearchInputs,
  evidence: RingEvidenceAccumulator,
): RingSkipReason | undefined {
  if (ring.kind === "git-history" && !inputs.hasGitMetadata) return "no-git-metadata";
  if (requiresRelationshipOrHistoryRings(inputs.query) || ring.kind === "lexical") return undefined;
  if (evidence.verifiedDefinitionContext === true) return "verified-target-context";
  if (
    hasVerifiedTargetContext(inputs.query, inputs.targetDecision, inputs.retrievalIntent, evidence)
  )
    return "verified-target-context";
  if (
    inputs.targetDecision.kind !== "contextual" &&
    isCompleteExactLiteralLookup(inputs.query, evidence.diagnostics, inputs.targetDecision)
  )
    return "complete-exact-lookup";
  if (ring.kind === "git-history") return undefined;
  return lookupAugmentationSkipReason(
    inputs.query,
    inputs.anchors,
    inputs.hasGitMetadata,
    evidence.diagnostics,
    inputs.targetDecision,
  );
}

function hasVerifiedTargetContext(
  query: RetrievalQuery,
  decision: QueryTargetDecision,
  intent: RetrievalIntent,
  evidence: Pick<RingRunSummary, "atoms" | "primaryContentIdentities" | "diagnostics">,
): boolean {
  // The full contextual lexical/semantic request already ran. One certified target proves
  // presence only; it does not certify an answer or the completeness of contextual dimensions.
  return (
    decision.kind === "contextual" &&
    decision.targets.length === 1 &&
    !requiresNamedDiscovery(decision) &&
    intent !== "diagnostic-search" &&
    !requiresRelationshipOrHistoryRings(query) &&
    evidence.diagnostics?.coverage?.incomplete === false &&
    certifiedContentPaths(evidence.atoms, evidence.primaryContentIdentities ?? []).size > 0
  );
}

function requiresNamedDiscovery(decision: QueryTargetDecision): boolean {
  return (
    decision.definitionRequested ||
    decision.targets.some((target) => DOCUMENT_REFERENCE_ANCHOR_RE.test(target.term))
  );
}

function reserveAvailableRing(
  governor: GovernorState,
  ring: RetrievalRing,
  inputs: SearchInputs,
): RingReservation {
  return elapsedDeadlineStop(governor, inputs) ?? reserveRingSearchCalls(governor, ring, inputs);
}

function lexicalContentIdentities(
  result: RingResult,
  previous: readonly ContentEvidenceIdentity[],
): readonly ContentEvidenceIdentity[] {
  return result.primaryContentIdentities ?? previous;
}

function skipPlannedRing(
  ring: RetrievalRing,
  inputs: SearchInputs,
  evidence: RingEvidenceAccumulator,
  decisions: RingDecisionAudit,
): boolean {
  const reason = optionalRingSkipReason(ring, inputs, evidence);
  if (reason === undefined) return false;
  decisions.skippedRingKinds.push(ring.kind);
  if (!decisions.ringSkipReasons.includes(reason)) decisions.ringSkipReasons.push(reason);
  if (reason === "no-git-metadata" && requiresRelationshipOrHistoryRings(inputs.query))
    evidence.uncertainty.push(
      toolUnavailable(
        "git-history unavailable: selected scope has no Git metadata",
        inputs.nowMs(),
      ),
    );
  return true;
}

interface ExecutedRing {
  governor: GovernorState;
  result: RingResult;
  marker?: undefined;
}
interface StoppedRing {
  governor: GovernorState;
  marker: UncertaintyMarker;
  result?: undefined;
}
async function runReservedRing(
  ring: RetrievalRing,
  inputs: SearchInputs,
  current: GovernorState,
  decisions: RingDecisionAudit,
): Promise<ExecutedRing | StoppedRing> {
  const reservation = reserveAvailableRing(current, ring, inputs);
  if (reservation.marker !== undefined)
    return { governor: reservation.governor, marker: reservation.marker };
  let governor = reservation.governor;
  const grant: SemanticRefreshUsageGrant = (delta): boolean => {
    throwIfCancelled(inputs.signal);
    if (inputs.nowMs() >= inputs.deadlineAtMs) return false;
    const next = applyUsage(governor, usageDelta(delta));
    if (next.status === "budget-exhausted") return false;
    governor = next;
    return true;
  };
  decisions.executedRingKinds.push(ring.kind);
  const result = await runRing(ring, {
    ...inputs,
    reservedRingSearchCalls: reservation.governor.usage.searchCalls - current.usage.searchCalls,
    resolveRepoSemanticSearchProvider: semanticProviderResolver(inputs, grant),
    tryReserveAdditionalSearchCall: (): boolean => {
      if (governor.usage.searchCalls >= governor.plan.budget.searchCallsMax) return false;
      governor = applyUsage(governor, usageDelta({ searchCalls: 1 }));
      return true;
    },
  });
  return { governor, result };
}

interface RingEvidenceAccumulator {
  contextualFallbackCandidates?: readonly ContextualFallbackCandidate[] | undefined;
  reusedEvidenceAtomCount?: number;
  symbolDiscovery?: SymbolDiscoveryResult;
  verifiedDefinitionContext?: boolean;
  knownFitFileBytes?: ReadonlyMap<string, number> | undefined;
  focusDocumentPaths?: readonly string[] | undefined;
  atoms: EvidenceAtom[];
  omitted: OmittedContextEntry[];
  uncertainty: UncertaintyMarker[];
  diagnostics: ContextPackDiagnostics | undefined;
  endpointContentIdentities: readonly ContentEvidenceIdentity[];
  primaryContentIdentities: readonly ContentEvidenceIdentity[];
}
function newRingEvidence(): RingEvidenceAccumulator {
  return {
    atoms: [],
    omitted: [],
    uncertainty: [],
    diagnostics: undefined,
    endpointContentIdentities: [],
    primaryContentIdentities: [],
  };
}
function appendRingEvidence(evidence: RingEvidenceAccumulator, result: RingResult): void {
  evidence.knownFitFileBytes ??= result.knownFitFileBytes;
  evidence.focusDocumentPaths ??= result.focusDocumentPaths;
  evidence.endpointContentIdentities =
    result.endpointContentIdentities ?? evidence.endpointContentIdentities;
  if (evidence.diagnostics === undefined) {
    evidence.diagnostics = result.diagnostics;
    evidence.contextualFallbackCandidates = result.contextualFallbackCandidates;
  }
  evidence.primaryContentIdentities = lexicalContentIdentities(
    result,
    evidence.primaryContentIdentities,
  );
  for (const atom of result.atoms) evidence.atoms.push(atom);
  for (const omission of result.omitted) evidence.omitted.push(omission);
  for (const marker of result.uncertainty) evidence.uncertainty.push(marker);
}
function newRingDecisions(stopped: readonly RetrievalRing[] = []): RingDecisionAudit {
  return {
    executedRingKinds: [],
    skippedRingKinds: [],
    stoppedRingKinds: stopped.map((ring) => ring.kind),
    ringSkipReasons: [],
    augmentationDisposition: "not-reached",
    augmentationSkipped: false,
  };
}

function recordStoppedRings(rings: readonly RetrievalRing[], decisions: RingDecisionAudit): void {
  for (const ring of rings) {
    if (
      !decisions.executedRingKinds.includes(ring.kind) &&
      !decisions.skippedRingKinds.includes(ring.kind)
    )
      decisions.stoppedRingKinds.push(ring.kind);
  }
}

function declarationCoverageAllowsVerification(
  coverage: ContextCoverageDiagnostics | undefined,
): boolean {
  return (
    coverage !== undefined &&
    coverage.filesScanned === coverage.filesAfterPolicy &&
    (!coverage.incomplete || onlyRetainedMatchesLimited(coverage)) &&
    coverage.reasons.every((reason) => reason === "match-cap")
  );
}

function shouldDiscoverDefinitionsBeforeGraphs(
  inputs: SearchInputs,
  evidence: RingEvidenceAccumulator,
): boolean {
  return (
    evidence.symbolDiscovery === undefined &&
    inputs.targetDecision.kind === "contextual" &&
    inputs.targetDecision.definitionRequested &&
    inputs.retrievalIntent !== "diagnostic-search" &&
    !requiresRelationshipOrHistoryRings(inputs.query) &&
    declarationCoverageAllowsVerification(evidence.diagnostics?.coverage) &&
    certifiedContentPaths(evidence.atoms, evidence.primaryContentIdentities).size > 0
  );
}

async function runAllRings(
  rings: readonly RetrievalRing[],
  inputs: SearchInputs,
  initialGovernor: GovernorState,
): Promise<RingRunSummary> {
  const blocked = initialBlockedRingSummary(initialGovernor, inputs);
  if (blocked !== undefined) return blocked;
  const evidence = newRingEvidence();
  let governor = initialGovernor;
  const decisions = newRingDecisions();
  for (const ring of rings) {
    throwIfCancelled(inputs.signal);
    governor = await discoverRequiredDefinitionsForRing(ring, inputs, evidence, governor);
    if (skipPlannedRing(ring, inputs, evidence, decisions)) {
      governor = advanceRing(governor);
      continue;
    }
    if (!canContinue(governor)) {
      break;
    }
    const execution = await runReservedRing(
      ring,
      endpointPriorityInputs(ring, diagnosticHistoryInputs(ring, inputs, evidence), evidence),
      governor,
      decisions,
    );
    governor = execution.governor;
    if (execution.marker !== undefined) {
      evidence.uncertainty.push(execution.marker);
      break;
    }
    const result = execution.result;
    throwIfCancelled(inputs.signal);
    appendRingEvidence(evidence, result);
    const afterRing = applyUsage(governor, result.usage);
    if (afterRing.status === "budget-exhausted") {
      governor = afterRing;
      evidence.uncertainty.push(
        budgetClipped(afterRing.stopReason ?? "budget exhausted", inputs.nowMs()),
      );
      break;
    }
    governor = advanceRing(afterRing);
  }
  if (governor.status === "running") {
    governor = complete(governor);
  }
  recordStoppedRings(rings, decisions);
  return { ...evidence, governor, decisions };
}

function endpointPriorityInputs(
  ring: RetrievalRing,
  inputs: SearchInputs,
  evidence: RingEvidenceAccumulator,
): SearchInputs {
  if (ring.kind !== "structural" || !queryTargetsRouteImplementation(inputs.query.text))
    return inputs;
  const admitted = certifiedContentPaths(evidence.atoms, evidence.endpointContentIdentities);
  const paths = (evidence.diagnostics?.rankedCandidates ?? [])
    .filter((candidate) => candidate.bucket === "source" && admitted.has(candidate.scopePath))
    .map((candidate) => candidate.scopePath);
  return { ...inputs, endpointPreferredSourcePaths: paths };
}

function diagnosticHistoryInputs(
  ring: RetrievalRing,
  inputs: SearchInputs,
  evidence: RingEvidenceAccumulator,
): SearchInputs {
  if (
    ring.kind !== "git-history" ||
    inputs.retrievalIntent !== "diagnostic-search" ||
    requiresRelationshipOrHistoryRings({
      ...inputs.query,
      text: extractRetrievalChannels(inputs.query.text, 8).questionText,
    })
  )
    return inputs;
  const paths = [
    ...new Set([...(inputs.admittedPaths ?? []), ...evidence.atoms.map((atom) => atom.scopePath)]),
  ].filter((path) => isAdmittedMetadataPath(path, inputs.searchScope, undefined));
  if (paths.length === 0) return inputs;
  // History enriches already admitted/discovered diagnostic candidates. A shared commit is not
  // evidence that another file is relevant to this failure; explicit history requests stay broad.
  return { ...inputs, searchScope: { ...inputs.searchScope, relativePaths: paths } };
}

async function discoverRequiredDefinitionsForRing(
  ring: RetrievalRing,
  inputs: SearchInputs,
  evidence: RingEvidenceAccumulator,
  governor: GovernorState,
): Promise<GovernorState> {
  if (ring.kind === "lexical" || !shouldDiscoverDefinitionsBeforeGraphs(inputs, evidence))
    return governor;
  const discovery = await inputs.discoverDefinitions(governor, evidence);
  throwIfCancelled(inputs.signal);
  evidence.symbolDiscovery = discovery.evidence;
  evidence.verifiedDefinitionContext = discovery.verified;
  const previousCount = evidence.atoms.length;
  const seen = new Set(evidence.atoms.map((atom) => atom.stableId));
  for (const atom of discovery.evidence.atoms) pushUniqueAtom(evidence.atoms, seen, atom);
  evidence.reusedEvidenceAtomCount =
    discovery.evidence.atoms.length - (evidence.atoms.length - previousCount);
  for (const marker of discovery.evidence.uncertainty) evidence.uncertainty.push(marker);
  return discovery.governor;
}

export interface ExcerptInputs {
  readonly query?: RetrievalQuery | undefined;
  readonly firstExcerptRound?: boolean | undefined;
  readonly previousExcerptResults?: ReadonlyMap<string, ReadPathExcerptWindowsResult> | undefined;
  readonly routeCoverage?: RouteTraceCoverage | undefined;
  readonly priorityPaths?: ReadonlySet<string> | undefined;
  readonly coveragePlan?: RouteCoverageReadPlan | undefined;
  readonly knownFitFileBytes?: ReadonlyMap<string, number> | undefined;
  readonly anchors?: readonly string[] | undefined;
  readonly searchScope: SearchScope;
  readonly fs: WorkspaceFs;
  readonly budget: ExplorationBudget;
  readonly initialUsage: ExplorationUsage;
  readonly atomsByPath: ReadonlyMap<string, readonly EvidenceAtom[]>;
  readonly nowMs: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly deadlineAtMs: number;
}

type ExcerptStopReason = "file-grant" | "byte-grant" | "deadline";
interface ExcerptReadObservation {
  readonly plannedQueryFacetCount?: number | undefined;
  readonly servedQueryFacetCount?: number | undefined;
  readonly requestedStaticCallCycleCount?: number | undefined;
  readonly plannedStaticCallCycleCount?: number | undefined;
  readonly omittedRangeCount: number;
  readonly truncatedWindowCount: number;
  readonly unreadFileCount: number;
  readonly stopReasons: readonly ExcerptStopReason[];
  readonly readBudgetBlocked: boolean;
  readonly ordinaryRangeCount?: number | undefined;
  readonly ordinaryServedRangeCount?: number | undefined;
  readonly deferredDefinitionRangeCount?: number | undefined;
}

export interface ExcerptReadSummary {
  readonly bytesConsumed?: number | undefined;
  readonly filesRead?: number | undefined;
  readonly observation?: ExcerptReadObservation | undefined;
  readonly omitted?: readonly OmittedContextEntry[] | undefined;
  readonly byteBudgetOmittedPaths?: readonly string[] | undefined;
  readonly readWindowCount?: number | undefined;
  readonly anchoredWindowCount?: number | undefined;
  readonly excerpts: ReadonlyMap<string, readonly ExcerptWindow[]>;
  readonly uncertainty: readonly UncertaintyMarker[];
  // True when the absolute deadline stopped excerpt reading — either a read observed it after
  // returning, or the excerpt facade itself stopped a read with reason `timeout`. Reported rather
  // than inferred so the completion status cannot claim an unblocked elapsed budget (#3347 P1).
  readonly elapsedBudgetBlocked: boolean;
}

type PackCacheIdentity = readonly string[];

interface CandidateOrdering {
  readonly rankingObservation?: RankingSelectionObservation | undefined;
  readonly priorityPaths?: ReadonlySet<string>;
  readonly kept: readonly CandidateFile[];
  readonly omitted: readonly OmittedContextEntry[];
}

interface LineWindow {
  readonly startLine: number;
  readonly endLine: number;
}

const DEFAULT_EXCERPT_WINDOW: LineWindow = { startLine: 1, endLine: 200 };
const MAX_EXCERPT_WINDOW_BYTES = 8192;
const SINGLE_LINE_EXCERPT_CONTEXT_LINES = 3;
const DISCOVERED_DEFINITION_CONTEXT_AFTER = 24;
// Dependency lockfiles surfaced for project-metadata questions (unchanged behaviour). The manifest
// basenames themselves now come from the shared ecosystem registry (CANONICAL_MANIFEST_BASENAMES),
// which is a superset of the prior JS/TS-only list and additionally covers Maven/Gradle/Go/Rust/
// Python/.NET/etc., so "Which Java version does this project use?" injects pom.xml/build.gradle as
// deterministic score-1 metadata atoms.
const PROJECT_METADATA_LOCKFILES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;
const PROJECT_METADATA_FILENAMES: readonly string[] = [
  ...CANONICAL_MANIFEST_BASENAMES,
  ...PROJECT_METADATA_LOCKFILES,
];
const REPOSITORY_OVERVIEW_FILENAMES = [
  "README.md",
  "readme.md",
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "docs/README.md",
  "docs/architecture.md",
  "docs/ARCHITECTURE.md",
  "docs/adr/README.md",
] as const;
const WORKSPACE_PACKAGE_DIRS = ["packages", "apps", "services", "libs"] as const;
const WORKSPACE_MANIFEST_BYTES_MAX = DEFAULT_SEARCH_LIMITS.maxBytesPerFileScanned;
const WORKSPACE_PATTERN_CHARS_MAX = 1_024;
const SYMBOL_FILE_EXTENSIONS = [
  "cs",
  "fs",
  "go",
  "graphql",
  "gql",
  "groovy",
  "java",
  "ts",
  "tsx",
  "js",
  "jsx",
  "kt",
  "kts",
  "mts",
  "cts",
  "mjs",
  "cjs",
  "php",
  "proto",
  "py",
  "pyi",
  "rb",
  "rs",
  "scala",
  "swift",
  "vb",
  "vue",
] as const;
const SYMBOL_FILE_EXTENSION_SET: ReadonlySet<string> = new Set(SYMBOL_FILE_EXTENSIONS);
const SYMBOL_FILE_MATCHES_MAX = 96;
const DOCUMENT_REFERENCE_MATCHES_MAX = 8;
const MAX_DOCUMENT_REFERENCE_ANCHORS = 4;
const DOCUMENT_REFERENCE_ANCHOR_RE = /^(?:adr|rfc)-\d{3,6}$/u;
const SYMBOL_FILE_SEARCH_LIMITS = {
  maxFilesScanned: null,
  maxMatchesReturned: SYMBOL_FILE_MATCHES_MAX,
  maxBytesPerFileScanned: DEFAULT_SEARCH_LIMITS.maxBytesPerFileScanned,
  elapsedMsMax: DEFAULT_SEARCH_LIMITS.elapsedMsMax,
} as const;
const DOCUMENT_REFERENCE_SEARCH_LIMITS = {
  maxFilesScanned: null,
  maxMatchesReturned: DOCUMENT_REFERENCE_MATCHES_MAX,
  maxBytesPerFileScanned: DEFAULT_SEARCH_LIMITS.maxBytesPerFileScanned,
  elapsedMsMax: DEFAULT_SEARCH_LIMITS.elapsedMsMax,
} as const;
const SYMBOL_LINE_SCAN_BYTES_MAX = 2_097_152;

function basename(scopePath: string): string {
  const index = scopePath.lastIndexOf("/");
  return index >= 0 ? scopePath.slice(index + 1) : scopePath;
}

function compareByScopePath(a: OmittedContextEntry, b: OmittedContextEntry): number {
  return compareStrings(a.scopePath, b.scopePath);
}

function isKeikoEvidenceArtifact(scopePath: string): boolean {
  return scopePath.toLowerCase().startsWith(".keiko/evidence/");
}

function isLockfilePath(scopePath: string): boolean {
  return isEcosystemLockfile(basename(scopePath));
}

function dirname(scopePath: string): string {
  const index = scopePath.lastIndexOf("/");
  return index <= 0 ? "" : scopePath.slice(0, index);
}

function joinScopePath(base: string, filename: string): string {
  return base.length === 0 ? filename : `${base}/${filename}`;
}

function projectMetadataQueryFingerprint(query: RetrievalQuery): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        kind: "project-metadata",
        queryKind: query.kind,
        text: query.text,
        caseSensitive: query.caseSensitive,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function selectedFileQueryFingerprint(query: RetrievalQuery): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        kind: "explicit-selected-file",
        queryKind: query.kind,
        text: query.text,
        caseSensitive: query.caseSensitive,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function wantsProjectMetadata(input: OrchestratorInput, intent: RetrievalIntent): boolean {
  if (intent === "project-metadata" || intent === "repository-overview") {
    return true;
  }
  const question = extractRetrievalChannels(input.query.text, 8).questionText;
  return (
    classifyRetrievalIntent(question).intent === "project-metadata" ||
    requestsDependencyMetadata(question)
  );
}

function wantsRepositoryOverview(intent: RetrievalIntent): boolean {
  return intent === "repository-overview";
}

function metadataRootsForScope(scope: SelectedScope): readonly string[] {
  if (scope.relativePaths.length === 0) {
    return [""];
  }
  const roots = new Set<string>();
  for (const entry of scope.relativePaths) {
    if (!isValidScopePath(entry, { mustBeRelative: true })) {
      continue;
    }
    roots.add(scope.kind === "files" ? dirname(entry) : entry);
  }
  return [...roots].sort((a, b) => a.localeCompare(b));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type MetadataCoverageIssue =
  | "workspace-manifest-byte-limit"
  | "workspace-manifest-read-unavailable"
  | "workspace-manifest-shape-unsupported"
  | "workspace-pattern-length-limit"
  | "workspace-pattern-shape-unsupported";

function recordMetadataCoverageIssue(
  cache: FileExistenceCache | undefined,
  issue: MetadataCoverageIssue,
  count = 1,
): void {
  if (cache === undefined || count <= 0) return;
  cache.metadataCoverageIssues.set(issue, (cache.metadataCoverageIssues.get(issue) ?? 0) + count);
}

function descriptorReadExceededLimit(error: unknown): boolean {
  return isRecord(error) && error.reason === "too-large";
}

async function readBoundedWorkspaceManifest(
  fs: WorkspaceFs,
  absolutePath: string,
  cache?: FileExistenceCache,
): Promise<string | undefined> {
  try {
    const stat = fs.stat(absolutePath);
    if (!stat.isFile || stat.size > WORKSPACE_MANIFEST_BYTES_MAX) {
      recordMetadataCoverageIssue(cache, "workspace-manifest-byte-limit");
      return undefined;
    }
    const boundedRead = fs.readFileBytes;
    // ADR-0005 D1: a bounded lane, or no advisory metadata at all. Falling back to the unbounded
    // `readFileUtf8` and checking the cap afterwards materializes the entire file first, so the cap
    // stops bounding anything — the exact class this PR removed from the workspace read lanes.
    if (boundedRead === undefined) {
      recordMetadataCoverageIssue(cache, "workspace-manifest-read-unavailable");
      return undefined;
    }
    const bytes = await boundedRead.call(
      fs,
      absolutePath,
      WORKSPACE_MANIFEST_BYTES_MAX,
      "reject",
      stat,
    );
    if (
      bytes.length !== stat.size ||
      !isWorkspacePathSnapshotCurrent(fs, absolutePath, absolutePath, stat)
    ) {
      recordMetadataCoverageIssue(cache, "workspace-manifest-read-unavailable");
      return undefined;
    }
    const decoded = decodeTextFileBytes(bytes);
    if (decoded === undefined)
      recordMetadataCoverageIssue(cache, "workspace-manifest-shape-unsupported");
    return decoded?.text;
  } catch (error) {
    rethrowMetadataCancellation(error);
    recordMetadataCoverageIssue(
      cache,
      descriptorReadExceededLimit(error)
        ? "workspace-manifest-byte-limit"
        : "workspace-manifest-read-unavailable",
    );
    return undefined;
  }
}

function workspacePatternEntries(
  workspaces: unknown,
  cache?: FileExistenceCache,
): readonly unknown[] | undefined {
  if (Array.isArray(workspaces)) {
    return workspaces.map((entry: unknown): unknown => entry);
  }
  if (isRecord(workspaces) && Array.isArray(workspaces.packages)) {
    return workspaces.packages.map((entry: unknown): unknown => entry);
  }
  if (workspaces !== undefined) {
    recordMetadataCoverageIssue(cache, "workspace-manifest-shape-unsupported");
  }
  return undefined;
}

function boundedWorkspacePatterns(
  entries: readonly unknown[],
  cache?: FileExistenceCache,
): readonly string[] {
  const patterns: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      recordMetadataCoverageIssue(cache, "workspace-pattern-shape-unsupported");
    } else if (entry.length > WORKSPACE_PATTERN_CHARS_MAX) {
      recordMetadataCoverageIssue(cache, "workspace-pattern-length-limit");
    } else {
      patterns.push(entry);
    }
  }
  return patterns;
}

async function readWorkspacePatterns(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  control: MetadataTraversalControl,
  existsCache?: FileExistenceCache,
): Promise<readonly string[]> {
  if (!metadataTraversalCanContinue(control)) return [];
  if (!fileExistsInSearchScope(searchScope, fs, "package.json", existsCache)) {
    return [];
  }
  let rawText: string | undefined;
  try {
    const contained = canonicalContainedSearchPath(searchScope, fs, "package.json");
    if (contained === undefined) {
      recordMetadataCoverageIssue(existsCache, "workspace-manifest-read-unavailable");
      return [];
    }
    rawText = await readBoundedWorkspaceManifest(fs, contained.path, existsCache);
  } catch (error) {
    rethrowMetadataCancellation(error);
    recordMetadataCoverageIssue(existsCache, "workspace-manifest-read-unavailable");
  }
  if (!metadataTraversalCanContinue(control)) return [];
  if (rawText === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!isRecord(parsed)) {
      recordMetadataCoverageIssue(existsCache, "workspace-manifest-shape-unsupported");
      return [];
    }
    const entries = workspacePatternEntries(parsed.workspaces, existsCache);
    return entries === undefined ? [] : boundedWorkspacePatterns(entries, existsCache);
  } catch {
    recordMetadataCoverageIssue(existsCache, "workspace-manifest-shape-unsupported");
    return [];
  }
}

// Strips trailing "/" one character at a time instead of via `/\/+$/u` (SonarCloud S8786): that
// pattern is unanchored at the start, so a long run of "/" that never reaches the string's true end
// forces the engine to retry the backtrack at every position within the run, giving O(n²) work. A
// manual scan from the end can't backtrack and is O(n).
// Exported for the co-located S8786 pin (#3347); not a package public surface.
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

// Exported for the co-located S8786 pin (#3347); not a package public surface.
export function normalizeWorkspacePattern(pattern: string): string | undefined {
  let normalized = pattern.trim().replaceAll("\\", "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = stripTrailingSlashes(normalized);
  if (normalized.length === 0 || normalized.startsWith("../") || normalized.includes("/../")) {
    return undefined;
  }
  return normalized;
}

type BoundedDirectoryReadStatus = "complete" | "truncated" | "unavailable";

interface BoundedDirectoryRead {
  readonly entries: readonly WorkspaceDirEntry[];
  readonly status: BoundedDirectoryReadStatus;
}

type MetadataFailureObserver = (error: unknown, scopePath: string) => void;

interface MetadataTraversalControl {
  readonly recordUnavailable?: MetadataFailureObserver | undefined;
  readonly signal: AbortSignal | undefined;
  readonly nowMs: () => number;
  readonly deadlineAtMs: number;
}

type MetadataUnavailableReason =
  | "permission-denied"
  | "filesystem-unavailable"
  | "containment-denied"
  | "directory-changed"
  | "streaming-unavailable"
  | "deadline"
  | "unexpected";

class MetadataDirectoryUnavailableError extends Error {
  public constructor(public readonly reason: MetadataUnavailableReason) {
    super("metadata directory inspection unavailable");
    this.name = "MetadataDirectoryUnavailableError";
  }
}

function metadataUnavailableReason(error: unknown): MetadataUnavailableReason {
  if (error instanceof MetadataDirectoryUnavailableError) return error.reason;
  if (isMetadataTraversalDeadline(error)) return "deadline";
  if (error instanceof PathEscapeError || error instanceof PathDeniedError)
    return "containment-denied";
  if (safeProperty(error, "reason") === "directory-membership-changed") return "directory-changed";
  const code = errorKindOf(error);
  if (code === "EACCES" || code === "EPERM") return "permission-denied";
  return isExpectedWorkspaceRootFailure(error) ? "filesystem-unavailable" : "unexpected";
}

function metadataUnavailableErrorKind(reason: MetadataUnavailableReason): ActivityLogErrorKind {
  if (reason === "deadline") return "timeout";
  if (reason === "containment-denied" || reason === "permission-denied") return "permission-denied";
  return reason === "unexpected" ? "internal" : "unavailable";
}

function metadataUnavailableEvent(
  error: unknown,
  scopePath: string,
  identity: ConnectedContextActivityIdentity,
  correlationId: string,
): ServerLogEvent {
  const reason = metadataUnavailableReason(error);
  const frames = keikoStackFrames(error);
  const causes = causeChain(error);
  return activityLogEvent(
    SEARCH_METADATA_UNAVAILABLE_OPERATION,
    { correlationId, errorKind: metadataUnavailableErrorKind(reason) },
    {
      scopeIdentitySha256: identity.scopeIdentitySha256,
      queryIdentitySha256: identity.queryIdentitySha256,
      scopePathDigest: createHash("sha256").update(scopePath).digest("hex"),
      reason,
      failureKind: connectedContextFailureKind(error),
      ...(frames.length === 0 ? {} : { frames }),
      ...(causes.length === 0 ? {} : { causeChain: causes }),
      completeness: "partial",
      loss: "none",
    },
  );
}

class MetadataTraversalDeadlineError extends Error {
  public constructor() {
    super("project metadata traversal deadline reached");
    this.name = "MetadataTraversalDeadlineError";
  }
}

// `instanceof` walks the thrown value's prototype chain, and a hostile getPrototypeOf trap (a
// proxied error from an injected callback, e.g. a test/adversarial `detectWorkspace`) can make that
// walk throw. Matches `isConnectedContextCancellation`'s established degrade-to-false shape so a
// hostile trap can never be allowed to replace the original retrieval failure.
function isMetadataTraversalDeadline(error: unknown): boolean {
  try {
    return error instanceof MetadataTraversalDeadlineError;
  } catch {
    return false;
  }
}

function assertMetadataTraversalActive(control: MetadataTraversalControl): void {
  throwIfCancelled(control.signal);
  if (control.nowMs() >= control.deadlineAtMs) {
    throw new MetadataTraversalDeadlineError();
  }
}

function metadataTraversalOperation<T>(control: MetadataTraversalControl, run: () => T): T {
  assertMetadataTraversalActive(control);
  const result = run();
  assertMetadataTraversalActive(control);
  return result;
}

function metadataTraversalFs(fs: WorkspaceFs, control: MetadataTraversalControl): WorkspaceFs {
  const descriptorRead = fs.readFileUtf8SameDescriptor;
  const byteRead = fs.readFileBytes;
  const canonicalRoot = fs.canonicalWorkspaceRoot;
  const run = <T>(operation: () => T): T => metadataTraversalOperation(control, operation);
  return preserveOwnedRootAuthority(fs, {
    ...(fs.iterateDirectory === undefined ? {} : { iterateDirectory: fs.iterateDirectory }),
    readFileUtf8: (path): string => run(() => fs.readFileUtf8(path)),
    stat: (path): WorkspaceStat => run(() => fs.stat(path)),
    readDir: (path, maxEntries): readonly WorkspaceDirEntry[] =>
      run(() => fs.readDir(path, maxEntries)),
    realPath: (path): string => run(() => fs.realPath(path)),
    exists: (path): boolean => run(() => fs.exists(path)),
    ...(descriptorRead === undefined
      ? {}
      : {
          readFileUtf8SameDescriptor: (
            path: string,
            maxBytes: number,
            hardLinkPolicy: WorkspaceHardLinkPolicy,
            expected: WorkspaceStat,
          ): WorkspaceDescriptorUtf8Read =>
            run(() => descriptorRead.call(fs, path, maxBytes, hardLinkPolicy, expected)),
        }),
    ...(byteRead === undefined
      ? {}
      : {
          readFileBytes: async (
            path: string,
            maxBytes: number,
            hardLinkPolicy: WorkspaceHardLinkPolicy,
            expected: WorkspaceStat,
          ): Promise<Uint8Array> => {
            assertMetadataTraversalActive(control);
            const bytes = await byteRead.call(fs, path, maxBytes, hardLinkPolicy, expected);
            assertMetadataTraversalActive(control);
            return bytes;
          },
        }),
    ...(canonicalRoot === undefined
      ? {}
      : {
          canonicalWorkspaceRoot: (root: string): string => run(() => canonicalRoot.call(fs, root)),
        }),
  });
}

function cancellationGuardedWorkspaceFs(
  fs: WorkspaceFs,
  signal: AbortSignal | undefined,
): WorkspaceFs {
  return signal === undefined
    ? fs
    : metadataTraversalFs(fs, { signal, nowMs: () => 0, deadlineAtMs: Number.POSITIVE_INFINITY });
}

function metadataTraversalCanContinue(control: MetadataTraversalControl): boolean {
  throwIfCancelled(control.signal);
  return control.nowMs() < control.deadlineAtMs;
}

function rethrowMetadataCancellation(error: unknown): void {
  if (error instanceof CancelledError) throw error;
}

type ContainedSearchPath = ReturnType<typeof containedRealPathInfo>;

function canonicalContainedSearchPath(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  scopePath: string,
): ContainedSearchPath | undefined {
  const root = searchScope.workspace.root;
  const contained = containedRealPathInfo(fs, root, resolveWithinWorkspace(root, scopePath));
  return isCanonicalAllowedContainedPath(contained, root, scopePath) ? contained : undefined;
}

function safeReadDir(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  scopePath: string,
  maxEntries: number,
): BoundedDirectoryRead {
  if (scopePath.length > 0 && !isValidScopePath(scopePath, { mustBeRelative: true })) {
    return { entries: [], status: "unavailable" };
  }
  const root = searchScope.workspace.root;
  const abs = resolveWithinWorkspace(root, scopePath);
  try {
    const contained = containedRealPathInfo(fs, root, abs);
    if (!isCanonicalAllowedContainedPath(contained, root, scopePath)) {
      if (!isAllowedContainedPathParent(contained, root, scopePath)) {
        return { entries: [], status: "unavailable" };
      }
      return fs.exists(abs)
        ? { entries: [], status: "unavailable" }
        : { entries: [], status: "complete" };
    }
    if (!fs.stat(contained.path).isDirectory) {
      return { entries: [], status: "complete" };
    }
    const entries = fs.readDir(contained.path, maxEntries + 1);
    const truncated = entries.length > maxEntries;
    return {
      entries: truncated ? [] : entries,
      status: truncated ? "truncated" : "complete",
    };
  } catch (error) {
    rethrowMetadataCancellation(error);
    return { entries: [], status: "unavailable" };
  }
}

function metadataDirectoryPath(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  scopePath: string,
): string | undefined {
  if (scopePath.length > 0 && !isValidScopePath(scopePath, { mustBeRelative: true }))
    throw new MetadataDirectoryUnavailableError("containment-denied");
  const root = searchScope.workspace.root;
  const absolute = resolveWithinWorkspace(root, scopePath);
  const contained = containedRealPathInfo(fs, root, absolute);
  if (!isCanonicalAllowedContainedPath(contained, root, scopePath)) {
    if (isAllowedContainedPathParent(contained, root, scopePath) && !fs.exists(absolute))
      return undefined;
    throw new MetadataDirectoryUnavailableError("containment-denied");
  }
  const stat = fs.stat(contained.path);
  if (stat.isSymbolicLink) throw new MetadataDirectoryUnavailableError("containment-denied");
  return stat.isDirectory ? contained.path : undefined;
}

function recordUnavailableMetadataDirectory(
  error: unknown,
  scopePath: string,
  control: MetadataTraversalControl,
  cache: FileExistenceCache | undefined,
): void {
  if (cache !== undefined) cache.unavailableDirectoryInspections += 1;
  control.recordUnavailable?.(error, scopePath);
}

async function visitMetadataDirectory(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  scopePath: string,
  control: MetadataTraversalControl,
  cache: FileExistenceCache | undefined,
  visit: (entry: WorkspaceDirEntry) => void | Promise<void>,
): Promise<boolean> {
  try {
    assertMetadataTraversalActive(control);
    const path = metadataDirectoryPath(searchScope, fs, scopePath);
    if (path === undefined) return true;
    const iterate = fs.iterateDirectory;
    if (iterate === undefined) throw new MetadataDirectoryUnavailableError("streaming-unavailable");
    for await (const entry of iterate.call(fs, path)) {
      assertMetadataTraversalActive(control);
      await visit(entry);
    }
    assertMetadataTraversalActive(control);
    if (metadataDirectoryPath(searchScope, fs, scopePath) !== path)
      throw new MetadataDirectoryUnavailableError("directory-changed");
    return true;
  } catch (error) {
    rethrowMetadataCancellation(error);
    recordUnavailableMetadataDirectory(error, scopePath, control, cache);
    return false;
  }
}

async function canonicalManifestScopePathsInDir(
  dir: string,
  searchScope: SearchScope,
  fs: WorkspaceFs,
  maxResults: number,
  control: MetadataTraversalControl,
  existsCache?: FileExistenceCache,
  policy: { readonly cacheAbsentNames?: boolean; readonly rememberDirectory?: boolean } = {},
): Promise<readonly string[]> {
  if (!beginMetadataDirectory(existsCache, dir, policy.rememberDirectory !== false)) return [];
  const paths = new BoundedMetadataPaths(maxResults);
  const present = new Set<string>();
  const complete = await visitMetadataDirectory(
    searchScope,
    fs,
    dir,
    control,
    existsCache,
    (entry): void => {
      if (entry.isSymbolicLink || !entry.isFile) return;
      if (policy.cacheAbsentNames === true && PROJECT_METADATA_FILENAMES.includes(entry.name))
        present.add(entry.name);
      const path = joinScopePath(dir, entry.name);
      retainCanonicalMetadataPath(path, searchScope, fs, paths, existsCache);
    },
  );
  if (complete && policy.cacheAbsentNames === true)
    cacheAbsentMetadataNames(existsCache, dir, present);
  return paths.sorted();
}

function beginMetadataDirectory(
  cache: FileExistenceCache | undefined,
  dir: string,
  remember: boolean,
): boolean {
  if (cache === undefined) return true;
  if (cache.metadataDirectories.has(dir)) return false;
  if (remember && cache.metadataWildcardBases.has(dirname(dir))) return false;
  if (remember) cache.metadataDirectories.add(dir);
  return true;
}

function cacheAbsentMetadataNames(
  cache: FileExistenceCache | undefined,
  dir: string,
  present: ReadonlySet<string>,
): void {
  if (cache === undefined) return;
  for (const name of PROJECT_METADATA_FILENAMES)
    if (!present.has(name)) cache.files.set(joinScopePath(dir, name), false);
}

function isAdmittedMetadataPath(
  path: string,
  scope: SearchScope,
  cache: FileExistenceCache | undefined,
): boolean {
  if (!isValidScopePath(path, { mustBeRelative: true }) || isDenied(path)) return false;
  if (scope.relativePaths.length === 0) return true;
  const selected = cache?.metadataScopePaths ?? new Set(scope.relativePaths);
  let ancestor = path;
  for (;;) {
    if (selected.has(ancestor)) return true;
    const separator = ancestor.lastIndexOf("/");
    if (separator < 0) return false;
    ancestor = ancestor.slice(0, separator);
  }
}

function retainCanonicalMetadataPath(
  path: string,
  scope: SearchScope,
  fs: WorkspaceFs,
  paths: BoundedMetadataPaths,
  cache: FileExistenceCache | undefined,
): void {
  if (
    !isCanonicalMetadataFile(path) ||
    !isAdmittedMetadataPath(path, scope, cache) ||
    !fileExistsByContainedStat(scope, fs, path)
  )
    return;
  cache?.metadataRetention?.observe(path);
  paths.retain(path);
}

async function expandWorkspacePattern(
  pattern: string,
  searchScope: SearchScope,
  fs: WorkspaceFs,
  control: MetadataTraversalControl,
  maxResults: number,
  existsCache?: FileExistenceCache,
): Promise<readonly string[]> {
  if (!metadataTraversalCanContinue(control)) return [];
  const normalized = normalizeWorkspacePattern(pattern);
  if (normalized === undefined) {
    recordMetadataCoverageIssue(existsCache, "workspace-pattern-shape-unsupported");
    return [];
  }
  if (!normalized.includes("*")) {
    const dir = normalized.endsWith("/package.json")
      ? normalized.slice(0, -"/package.json".length)
      : normalized;
    return canonicalManifestScopePathsInDir(dir, searchScope, fs, maxResults, control, existsCache);
  }
  if (!normalized.endsWith("/*") || normalized.slice(0, -2).includes("*")) {
    recordMetadataCoverageIssue(existsCache, "workspace-pattern-shape-unsupported");
    return [];
  }
  return workspacePatternServiceManifests(
    normalized.slice(0, -2),
    searchScope,
    fs,
    control,
    maxResults,
    existsCache,
  );
}

async function workspacePatternServiceManifests(
  base: string,
  searchScope: SearchScope,
  fs: WorkspaceFs,
  control: MetadataTraversalControl,
  maxResults: number,
  existsCache?: FileExistenceCache,
): Promise<readonly string[]> {
  if (existsCache?.metadataWildcardBases.has(base) === true) return [];
  const manifests = new BoundedMetadataPaths(maxResults);
  const complete = await visitMetadataDirectory(
    searchScope,
    fs,
    base,
    control,
    existsCache,
    async (entry): Promise<void> => {
      if (!entry.isDirectory || entry.isSymbolicLink) return;
      const dir = joinScopePath(base, entry.name);
      if (!isValidScopePath(dir, { mustBeRelative: true }) || isDenied(dir)) return;
      for (const path of await canonicalManifestScopePathsInDir(
        dir,
        searchScope,
        fs,
        maxResults,
        control,
        existsCache,
        { rememberDirectory: false },
      ))
        manifests.retain(path);
    },
  );
  if (complete) existsCache?.metadataWildcardBases.add(base);
  return manifests.sorted();
}

async function workspacePackageManifestPaths(
  input: OrchestratorInput,
  searchScope: SearchScope,
  fs: WorkspaceFs,
  control: MetadataTraversalControl,
  maxResults: number,
  existsCache?: FileExistenceCache,
): Promise<readonly string[]> {
  if (input.scope.kind !== "workspace-root" || input.scope.relativePaths.length !== 0) return [];
  if (!metadataTraversalCanContinue(control)) return [];
  const patterns = new Set<string>(
    await readWorkspacePatterns(searchScope, fs, control, existsCache),
  );
  for (const dir of WORKSPACE_PACKAGE_DIRS) patterns.add(`${dir}/*`);
  const paths = new BoundedMetadataPaths(maxResults);
  for await (const expanded of iterateSequentialResults(
    [...patterns].sort(compareStrings),
    (pattern) =>
      metadataTraversalCanContinue(control)
        ? expandWorkspacePattern(pattern, searchScope, fs, control, maxResults, existsCache)
        : Promise.resolve([]),
  )) {
    for (const path of expanded) paths.retain(path);
    if (!metadataTraversalCanContinue(control)) break;
  }
  return paths.sorted();
}

function metadataAtom(
  scope: SelectedScope,
  scopePath: string,
  queryFingerprint: string,
  nowMs: () => number,
): EvidenceAtom {
  return {
    schemaVersion: scope.schemaVersion,
    stableId: evidenceAtomStableId({
      scopeId: scope.scopeId,
      scopePath,
      lineRange: undefined,
      provenanceKind: "file-listing",
      provenanceTool: "repo.projectMetadata",
      queryFingerprint,
    }),
    scopePath,
    lineRange: undefined,
    score: 1,
    provenance: {
      kind: "file-listing",
      tool: "repo.projectMetadata",
      queryFingerprint,
    },
    redactionState: "redacted",
    emittedAtMs: nowMs(),
    ledgerRef: undefined,
  };
}

function overviewAtom(
  scope: SelectedScope,
  scopePath: string,
  queryFingerprint: string,
  nowMs: () => number,
): EvidenceAtom {
  return {
    schemaVersion: scope.schemaVersion,
    stableId: evidenceAtomStableId({
      scopeId: scope.scopeId,
      scopePath,
      lineRange: undefined,
      provenanceKind: "file-listing",
      provenanceTool: "repo.repositoryOverview",
      queryFingerprint,
    }),
    scopePath,
    lineRange: undefined,
    score: 1,
    provenance: {
      kind: "file-listing",
      tool: "repo.repositoryOverview",
      queryFingerprint,
    },
    redactionState: "redacted",
    emittedAtMs: nowMs(),
    ledgerRef: undefined,
  };
}

function symbolFileQuery(input: OrchestratorInput, pattern: string): RetrievalQuery {
  return {
    kind: "file-pattern",
    text: pattern,
    caseSensitive: false,
    maxResults: SYMBOL_FILE_MATCHES_MAX,
    emittedAtMs: input.query.emittedAtMs,
  };
}

function documentReferenceAnchorTerms(plan: ExplorationPlan): readonly string[] {
  return plan.anchors
    .filter(
      (anchor) =>
        (anchor.kind === "identifier" || anchor.kind === "quoted") &&
        DOCUMENT_REFERENCE_ANCHOR_RE.test(anchor.term),
    )
    .map((anchor) => anchor.term)
    .slice(0, MAX_DOCUMENT_REFERENCE_ANCHORS);
}

function documentReferenceCoverageMarker(
  term: string,
  coverage: ContextCoverageDiagnostics,
  nowMs: () => number,
): UncertaintyMarker | undefined {
  if (!coverage.incomplete) return undefined;
  return discoveryCoverageMarker(
    `Document reference discovery for "${term}"`,
    coverage,
    `reasons=${coverage.reasons.join(",")}; ` +
      `filesScanned=${String(coverage.filesScanned)}, ` +
      `filesSkipped=${String(coverage.filesSkipped)}, ` +
      `matchesReturned=${String(coverage.matchesReturned)}`,
    nowMs(),
  );
}

function reserveAugmentationSearchTerms(
  terms: readonly string[],
  signal: AbortSignal | undefined,
  budget: AugmentationBudgetMeter,
): readonly string[] {
  throwIfCancelled(signal);
  return terms.length > 0 && budget.tryReserveSearchCall() ? terms : [];
}

type FilenameSearchRequest = Parameters<
  StructuralAdapterRequestContext["findFilesBatch"]
>[0][number];
interface FilenameSearchTarget {
  readonly kind: "symbol" | "document";
  readonly terms: readonly string[];
  readonly request: FilenameSearchRequest;
}

function filenameSearchTargets(
  inputs: DeterministicContextInputs,
): readonly FilenameSearchTarget[] {
  const { input, plan, signal, budget } = inputs;
  const symbols = reserveAugmentationSearchTerms(symbolFileAnchorTerms(plan), signal, budget);
  const documents = reserveAugmentationSearchTerms(
    documentReferenceAnchorTerms(plan),
    signal,
    budget,
  );
  const targets: FilenameSearchTarget[] = [];
  if (symbols.length > 0)
    targets.push({
      kind: "symbol",
      terms: symbols,
      request: {
        query: symbolFileQuery(input, "**/*"),
        limits: SYMBOL_FILE_SEARCH_LIMITS,
        filePatternGroups: {
          patterns: symbols.map((term) => `**/${term}.*`),
          maxMatchesPerPattern: SYMBOL_FILE_MATCHES_MAX,
        },
      },
    });
  if (documents.length > 0) {
    const maxMatches = DOCUMENT_REFERENCE_MATCHES_MAX * documents.length;
    targets.push({
      kind: "document",
      terms: documents,
      request: {
        query: { ...symbolFileQuery(input, "**/*"), maxResults: maxMatches },
        limits: { ...DOCUMENT_REFERENCE_SEARCH_LIMITS, maxMatchesReturned: maxMatches },
        filePatternGroups: {
          patterns: documents.map((term) => `**${term}*`),
          maxMatchesPerPattern: DOCUMENT_REFERENCE_MATCHES_MAX,
        },
      },
    });
  }
  return targets;
}

// eslint-disable-next-line complexity -- Guard chain keeps symbol-anchor filtering explicit.
function symbolFileAnchorTerms(plan: ExplorationPlan): readonly string[] {
  if (
    plan.retrievalIntent !== "targeted-code-search" &&
    plan.retrievalIntent !== "diagnostic-search"
  ) {
    return [];
  }
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const anchor of [...(plan.targetDecision?.targets ?? []), ...plan.anchors]) {
    if ((anchor.kind !== "identifier" && anchor.kind !== "quoted") || anchor.weight < 0.7) {
      continue;
    }
    if (
      !/^[a-z_$][a-z0-9_$-]+$/u.test(anchor.term) ||
      anchor.term.includes(".") ||
      DOCUMENT_REFERENCE_ANCHOR_RE.test(anchor.term)
    ) {
      continue;
    }
    if (!seen.has(anchor.term)) {
      seen.add(anchor.term);
      terms.push(anchor.term);
    }
    if (terms.length >= 8) {
      break;
    }
  }
  return terms;
}

interface SymbolLineScanControl {
  readonly signal: AbortSignal | undefined;
  readonly nowMs: () => number;
  readonly deadlineMs: number;
}

interface SymbolLineLookupResult {
  readonly lineNumber: number | undefined;
  readonly deadlineReached: boolean;
  readonly definitionMatch?: true;
}

function symbolLineDeadlineReached(control: SymbolLineScanControl): boolean {
  return control.nowMs() >= control.deadlineMs;
}

function sourceLineDefinesSymbol(
  sourceLines: readonly RepositorySourceLine[] | undefined,
  lineNumber: number,
  term: string,
): boolean {
  const structural = sourceLines?.[lineNumber - 1]?.structural;
  return (
    structural !== undefined && structuralLineLooksLikeSymbolDefinition(structural, term, false)
  );
}

// Exported only for deterministic cancellation/deadline regression coverage; this file is not a
// package export. The per-line guard ensures a bounded-but-large 2 MiB source cannot run past the
// request's absolute elapsed deadline after the descriptor read has completed.
export function scanFirstSymbolLine(
  rawText: string,
  term: string,
  control: SymbolLineScanControl,
  sourceLines?: readonly RepositorySourceLine[],
): SymbolLineLookupResult {
  const loweredTerm = term.toLowerCase();
  let firstOccurrence: number | undefined;
  let lineNumber = 1;
  let start = 0;
  while (start <= rawText.length) {
    throwIfCancelled(control.signal);
    if (symbolLineDeadlineReached(control)) {
      return { lineNumber: undefined, deadlineReached: true };
    }
    const newline = rawText.indexOf("\n", start);
    const line = rawText.slice(start, newline < 0 ? rawText.length : newline);
    if (sourceLineDefinesSymbol(sourceLines, lineNumber, term)) {
      return { lineNumber, deadlineReached: false, definitionMatch: true };
    }
    if (firstOccurrence === undefined && line.toLowerCase().includes(loweredTerm)) {
      firstOccurrence = lineNumber;
    }
    if (newline < 0) break;
    start = newline + 1;
    lineNumber += 1;
  }
  return { lineNumber: firstOccurrence, deadlineReached: false };
}

function boundedSymbolFileText(fs: WorkspaceFs, absolutePath: string): string | undefined {
  const stat = fs.stat(absolutePath);
  if (!stat.isFile || stat.size > SYMBOL_LINE_SCAN_BYTES_MAX) return undefined;
  const boundedRead = fs.readFileUtf8SameDescriptor;
  // ADR-0005 D1: bounded primitive or nothing. A port without it yields no symbol-line evidence
  // rather than an uncapped `readFileUtf8` whose size is only inspected once the whole file is
  // already resident. A pre-read stat is not a bound: the file it describes can grow before the
  // read, and the post-read length check has already paid the memory cost it was meant to refuse.
  if (boundedRead === undefined) return undefined;
  const read = boundedRead(absolutePath, SYMBOL_LINE_SCAN_BYTES_MAX, "reject", stat);
  return isWorkspacePathSnapshotCurrent(fs, absolutePath, absolutePath, stat)
    ? read.rawText
    : undefined;
}

function symbolLinesForPath(
  inputs: PrioritizedSymbolInputs,
  scopePath: string,
  terms: readonly string[],
  control: SymbolLineScanControl,
): ReadonlyMap<string, SymbolLineLookupResult> {
  throwIfCancelled(control.signal);
  if (symbolLineDeadlineReached(control)) return new Map();
  try {
    const contained = canonicalContainedSearchPath(inputs.searchScope, inputs.fs, scopePath);
    throwIfCancelled(control.signal);
    if (symbolLineDeadlineReached(control)) return new Map();
    const text =
      contained === undefined ? undefined : boundedSymbolFileText(inputs.fs, contained.path);
    if (text === undefined) return new Map();
    throwIfCancelled(control.signal);
    if (symbolLineDeadlineReached(control)) return new Map();
    const sourceLines = repositorySourceLines(text, scopePath);
    return new Map(
      terms.map((term) => [term, scanFirstSymbolLine(text, term, control, sourceLines)]),
    );
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    inputs.recordSymbolReadFailure(error, scopePath);
    return new Map();
  }
}

function symbolLineAtom(
  scope: SelectedScope,
  scopePath: string,
  lineNumber: number,
  queryFingerprint: string,
  nowMs: () => number,
  definitionMatch = false,
): EvidenceAtom {
  const lineRange = { startLine: lineNumber, endLine: lineNumber };
  const tool = definitionMatch ? "discovered-symbol-definition" : "repo.symbolFileDiscovery";
  return {
    schemaVersion: scope.schemaVersion,
    stableId: evidenceAtomStableId({
      scopeId: scope.scopeId,
      scopePath,
      lineRange,
      provenanceKind: "lexical-search",
      provenanceTool: tool,
      queryFingerprint,
    }),
    scopePath,
    lineRange,
    score: 1,
    provenance: {
      kind: "lexical-search",
      tool,
      queryFingerprint,
    },
    redactionState: "redacted",
    emittedAtMs: nowMs(),
    ledgerRef: undefined,
  };
}

function scopePathExtension(scopePath: string): string {
  const name = scopePath.slice(scopePath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

// True when `scopePath` is a `<term>.<code-extension>` definition file. The single-walk symbol glob
// `**/term.*` also matches multi-dot names like `term.test.tsx` (which the prior per-extension globs
// did not), so this restores the exact contract: keep only basenames equal to `term.<ext>` for a code
// extension — the implementation file, not its co-named spec/story. Exported for direct testing.
export function isSymbolDefinitionPath(scopePath: string, term: string): boolean {
  const extension = scopePathExtension(scopePath);
  return (
    (SYMBOL_FILE_EXTENSION_SET.has(extension) || isEcosystemSourceFile(scopePath)) &&
    basename(scopePath).toLowerCase() === `${term.toLowerCase()}.${extension}`
  );
}

interface SymbolDefinitionMatch {
  readonly atom: EvidenceAtom;
  readonly term: string;
  readonly priority: number;
}

interface SymbolDiscoveryResult {
  readonly atoms: readonly EvidenceAtom[];
  readonly uncertainty: readonly UncertaintyMarker[];
  readonly verifiedTerms?: ReadonlySet<string>;
  readonly observedTerms?: ReadonlySet<string>;
  readonly complete?: boolean;
}

function symbolCoverageIncomplete(
  term: string,
  coverage: ContextCoverageDiagnostics | undefined,
  nowMs: () => number,
): UncertaintyMarker | undefined {
  if (coverage?.incomplete !== true) {
    return undefined;
  }
  return discoveryCoverageMarker(
    `Symbol file discovery for "${term}"`,
    coverage,
    `reasons=${coverage.reasons.join(",")}; ` +
      `filesScanned=${String(coverage.filesScanned)}, ` +
      `filesSkipped=${String(coverage.filesSkipped)}, ` +
      `matchesReturned=${String(coverage.matchesReturned)}, ` +
      `limits=maxFilesScanned:${String(coverage.limits.maxFilesScanned)},` +
      `maxMatchesReturned:${String(coverage.limits.maxMatchesReturned)},` +
      `elapsedMsMax:${String(coverage.limits.elapsedMsMax)}`,
    nowMs(),
  );
}

function symbolDefinitionPriority(scopePath: string, term: string): number {
  const loweredPath = scopePath.toLowerCase();
  return (
    1 +
    (loweredPath.includes(`/src/`) || loweredPath.startsWith("src/") ? 0.4 : 0) +
    (isSymbolDefinitionPath(scopePath, term) ? 0.2 : 0) -
    (/(^|\/)(test|tests|spec|specs|__tests__)\//u.test(loweredPath) ? 0.3 : 0)
  );
}

function compareSymbolMatches(a: SymbolDefinitionMatch, b: SymbolDefinitionMatch): number {
  const priorityDelta = b.priority - a.priority;
  if (priorityDelta !== 0) {
    return priorityDelta;
  }
  return a.atom.scopePath.localeCompare(b.atom.scopePath);
}

function symbolLineDeadlineMarker(
  skippedCount: number,
  nowMs: () => number,
): UncertaintyMarker | undefined {
  if (skippedCount === 0) return undefined;
  return {
    kind: "scope-incomplete",
    claim:
      `Symbol line lookup reached the absolute elapsed deadline and skipped ` +
      `${String(skippedCount)} definition file(s); file-level symbol matches remain available.`,
    impactedAtomIds: [],
    emittedAtMs: nowMs(),
  };
}

interface SymbolFilenameMatches {
  readonly terms: readonly string[];
  readonly matches: readonly SymbolDefinitionMatch[];
  readonly uncertainty: readonly UncertaintyMarker[];
}

function symbolFilenameMatches(
  terms: readonly string[],
  result: SearchResult,
  nowMs: () => number,
): SymbolFilenameMatches {
  const matches: SymbolDefinitionMatch[] = [];
  for (const atom of result.atoms) {
    for (const term of terms) {
      if (isSymbolDefinitionPath(atom.scopePath, term)) {
        matches.push({ atom, term, priority: symbolDefinitionPriority(atom.scopePath, term) });
      }
    }
  }
  const marker = symbolCoverageIncomplete(terms.join(", "), result.coverage, nowMs);
  return { terms, matches, uncertainty: marker === undefined ? [] : [marker] };
}

async function collectFilenameMatches(
  inputs: DeterministicContextInputs,
  requestContext: StructuralAdapterRequestContext,
): Promise<{
  readonly symbols: SymbolFilenameMatches;
  readonly documents: DeterministicContextEvidence;
}> {
  const targets = filenameSearchTargets(inputs);
  const results = await requestContext.findFilesBatch(
    targets.map((target) => target.request),
    {
      signal: inputs.signal,
      searchHints: { retrievalIntent: effectiveRetrievalIntent(inputs.plan) },
    },
  );
  let symbols: SymbolFilenameMatches = { terms: [], matches: [], uncertainty: [] };
  let documents: DeterministicContextEvidence = { atoms: [], uncertainty: [] };
  for (const [index, target] of targets.entries()) {
    const result = results[index];
    if (result === undefined) throw new TypeError("Missing filename search result.");
    if (target.kind === "symbol")
      symbols = symbolFilenameMatches(target.terms, result, inputs.nowMs);
    else {
      const marker = documentReferenceCoverageMarker(
        target.terms.join(", "),
        result.coverage,
        inputs.nowMs,
      );
      documents = { atoms: result.atoms, uncertainty: marker === undefined ? [] : [marker] };
    }
  }
  return { symbols, documents };
}

function pushUniqueAtom(atoms: EvidenceAtom[], seen: Set<string>, atom: EvidenceAtom): void {
  if (seen.has(atom.stableId)) {
    return;
  }
  seen.add(atom.stableId);
  atoms.push(atom);
}

interface PrioritizedSymbolInputs {
  readonly recordSymbolReadFailure: SymbolReadFailureObserver;
  readonly input: OrchestratorInput;
  readonly searchScope: SearchScope;
  readonly fs: WorkspaceFs;
  readonly nowMs: () => number;
  readonly signal: AbortSignal | undefined;
  readonly deadlineAtMs: number;
}

// The per-match state the prioritized-symbol loop threads into one line lookup: the match itself,
// the loop's shared accumulator, and the scan control derived once from the request-scoped inputs.
// Kept apart from PrioritizedSymbolInputs so the request-scoped values stay one shared value.
interface SymbolLineAtomTarget {
  readonly match: SymbolDefinitionMatch;
  readonly atoms: EvidenceAtom[];
  readonly seen: Set<string>;
  readonly control: SymbolLineScanControl;
  readonly lookup: SymbolLineLookupResult | undefined;
  readonly verifiedTerms: Set<string>;
  readonly observedTerms: Set<string>;
}

function pushSymbolLineAtom(
  inputs: PrioritizedSymbolInputs,
  target: SymbolLineAtomTarget,
): boolean {
  const { match, atoms, seen, control, lookup } = target;
  const { atom, term } = match;
  if (lookup?.lineNumber === undefined) {
    return lookup?.deadlineReached === true || symbolLineDeadlineReached(control);
  }
  target.observedTerms.add(term);
  if (lookup.definitionMatch === true) target.verifiedTerms.add(term);
  pushUniqueAtom(
    atoms,
    seen,
    symbolLineAtom(
      inputs.input.scope,
      atom.scopePath,
      lookup.lineNumber,
      atom.provenance.queryFingerprint,
      inputs.nowMs,
      lookup.definitionMatch === true,
    ),
  );
  return false;
}

function orderSymbolMatchesForTerms(
  matches: readonly SymbolDefinitionMatch[],
  terms: readonly string[],
): readonly SymbolDefinitionMatch[] {
  const sorted = [...matches].sort(compareSymbolMatches);
  const firstPerTerm = new Set<SymbolDefinitionMatch>();
  for (const term of terms) {
    const match = sorted.find((entry) => entry.term === term);
    if (match !== undefined) firstPerTerm.add(match);
  }
  return [...firstPerTerm, ...sorted.filter((match) => !firstPerTerm.has(match))];
}

function withLexicalSymbolCandidates(
  matches: readonly SymbolDefinitionMatch[],
  terms: readonly string[],
  lexicalAtoms: readonly EvidenceAtom[],
): readonly SymbolDefinitionMatch[] {
  const combined = new Map(
    matches.map((match) => [`${match.atom.scopePath}\0${match.term}`, match]),
  );
  for (const atom of lexicalAtoms) {
    for (const term of terms) {
      const key = `${atom.scopePath}\0${term}`;
      if (!combined.has(key))
        combined.set(key, { atom, term, priority: symbolDefinitionPriority(atom.scopePath, term) });
    }
  }
  return [...combined.values()];
}

function scheduledSymbolMatches(
  inputs: PrioritizedSymbolInputs,
  matches: readonly SymbolDefinitionMatch[],
  terms: readonly string[],
  lookups: ReadonlyMap<string, ReadonlyMap<string, SymbolLineLookupResult>>,
): AsyncGenerator<SymbolDefinitionMatch> {
  return iterateSequentialResults(orderSymbolMatchesForTerms(matches, terms), (candidate) =>
    lookups.has(candidate.atom.scopePath)
      ? Promise.resolve(candidate)
      : groundedSchedulingYield(inputs.signal).then(() => candidate),
  );
}

async function collectPrioritizedSymbolAtoms(
  inputs: PrioritizedSymbolInputs,
  matches: readonly SymbolDefinitionMatch[],
  terms: readonly string[],
): Promise<SymbolDiscoveryResult> {
  const atoms: EvidenceAtom[] = [];
  const seen = new Set<string>();
  const verifiedTerms = new Set<string>();
  const observedTerms = new Set<string>();
  const lookups = new Map<string, ReadonlyMap<string, SymbolLineLookupResult>>();
  let complete = true;
  let deadlineSkippedCount = 0;
  let lineDeadlineReached = false;
  const control: SymbolLineScanControl = {
    signal: inputs.signal,
    nowMs: inputs.nowMs,
    deadlineMs: inputs.deadlineAtMs,
  };
  for await (const match of scheduledSymbolMatches(inputs, matches, terms, lookups)) {
    throwIfCancelled(inputs.signal);
    pushUniqueAtom(atoms, seen, match.atom);
    if (lineDeadlineReached) {
      deadlineSkippedCount += 1;
    } else {
      const fileLookups = cachedSymbolLines(inputs, match.atom.scopePath, terms, control, lookups);
      complete &&= fileLookups.size === terms.length;
      lineDeadlineReached = pushSymbolLineAtom(inputs, {
        match,
        atoms,
        seen,
        control,
        lookup: fileLookups.get(match.term),
        verifiedTerms,
        observedTerms,
      });
      if (lineDeadlineReached) deadlineSkippedCount += 1;
    }
  }
  return {
    atoms,
    verifiedTerms,
    observedTerms,
    complete: complete && !lineDeadlineReached,
    uncertainty: [symbolLineDeadlineMarker(deadlineSkippedCount, inputs.nowMs)].filter(
      (marker): marker is UncertaintyMarker => marker !== undefined,
    ),
  };
}

function cachedSymbolLines(
  inputs: PrioritizedSymbolInputs,
  scopePath: string,
  terms: readonly string[],
  control: SymbolLineScanControl,
  cache: Map<string, ReadonlyMap<string, SymbolLineLookupResult>>,
): ReadonlyMap<string, SymbolLineLookupResult> {
  const existing = cache.get(scopePath);
  if (existing !== undefined) return existing;
  const lines = symbolLinesForPath(inputs, scopePath, terms, control);
  cache.set(scopePath, lines);
  return lines;
}

function deterministicEvidenceObservers(
  args: Pick<AssembleGroundedPackInputs, "recordMetadataUnavailable" | "recordSymbolReadFailure">,
): Pick<DeterministicContextInputs, "recordMetadataUnavailable" | "recordSymbolReadFailure"> {
  return {
    recordMetadataUnavailable: args.recordMetadataUnavailable,
    recordSymbolReadFailure: args.recordSymbolReadFailure,
  };
}

async function collectSymbolFileAtoms(
  inputs: DeterministicContextInputs,
  requestContext: StructuralAdapterRequestContext,
): Promise<SymbolDiscoveryResult> {
  const { input, searchScope, fs, nowMs, signal, deadlineAtMs, recordSymbolReadFailure } = inputs;
  // Both requested filename families share discovery, including the early declaration phase.
  // Each remains a separately charged query with its own retention and coverage.
  const { symbols, documents } = await collectFilenameMatches(inputs, requestContext);
  const prioritized = await collectPrioritizedSymbolAtoms(
    { input, searchScope, fs, nowMs, signal, deadlineAtMs, recordSymbolReadFailure },
    withLexicalSymbolCandidates(symbols.matches, symbols.terms, inputs.lexicalAtoms ?? []),
    symbols.terms,
  );
  return {
    ...prioritized,
    atoms: [...prioritized.atoms, ...documents.atoms],
    uncertainty: [...symbols.uncertainty, ...prioritized.uncertainty, ...documents.uncertainty],
  };
}

interface StructuralEvidenceRecoveryInputs {
  readonly searchScope: SearchScope;
  readonly metadataFs: WorkspaceFs;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal | undefined;
  readonly nowMs: () => number;
  readonly recordMetadataUnavailable: MetadataFailureObserver;
}

const LOCAL_STRUCTURAL_FILESYSTEM_FAILURES: ReadonlySet<string> = new Set([
  "EACCES",
  "EPERM",
  "ENOENT",
  "ENOTDIR",
  "EIO",
  "ESTALE",
]);

function unavailableStructuralEvidence(
  error: WorkspaceReadError,
  inputs: StructuralEvidenceRecoveryInputs,
): DeterministicContextEvidence {
  const path = error.requestedPath;
  const cause = safeProperty(error, "cause");
  const kind = errorKindOf(cause);
  if (
    path === "." ||
    !isAdmittedMetadataPath(path, inputs.searchScope, undefined) ||
    !LOCAL_STRUCTURAL_FILESYSTEM_FAILURES.has(kind)
  )
    throw error;
  const root = inputs.searchScope.workspace.root;
  const currentFs = metadataTraversalFs(inputs.metadataFs, inputs);
  const contained = canonicalContainedSearchPath(inputs.searchScope, currentFs, "");
  if (contained?.path !== root) throw new PathDeniedError("Workspace root changed.", ".");
  // Root access remains mandatory; only a known unavailable descendant can be secondary evidence.
  currentFs.readDir(root, 1);
  inputs.recordMetadataUnavailable(cause, path);
  const emittedAtMs = inputs.nowMs();
  return {
    atoms: [],
    uncertainty: [
      toolUnavailable(
        "Supplementary structural evidence is unavailable for a subtree.",
        emittedAtMs,
      ),
      {
        kind: "scope-incomplete",
        claim: "Supplementary structural discovery could not inspect an unavailable subtree.",
        impactedAtomIds: [],
        emittedAtMs,
      },
    ],
  };
}

async function availableStructuralEvidence(
  inputs: StructuralEvidenceRecoveryInputs,
  work: () => Promise<DeterministicContextEvidence>,
): Promise<DeterministicContextEvidence> {
  try {
    return await work();
  } catch (error) {
    throwIfCancelled(inputs.signal);
    if (!(error instanceof WorkspaceReadError)) throw error;
    return unavailableStructuralEvidence(error, inputs);
  }
}

async function symbolFileAtoms(
  inputs: DeterministicContextInputs,
  requestContext: StructuralAdapterRequestContext,
): Promise<SymbolDiscoveryResult> {
  try {
    return await collectSymbolFileAtoms(inputs, requestContext);
  } catch (error) {
    throwIfCancelled(inputs.signal);
    if (!(error instanceof WorkspaceReadError)) throw error;
    return unavailableStructuralEvidence(error, inputs);
  }
}

interface DefinitionDiscoveryExecution {
  readonly evidence: SymbolDiscoveryResult;
  readonly governor: GovernorState;
  readonly verified: boolean;
}

function requiredDeclarationTargets(
  query: RetrievalQuery,
  decision: QueryTargetDecision,
): ReadonlySet<string> {
  const original = extractAnchors({ text: query.text, maxAnchors: query.text.length }).anchors;
  const required = new Set(
    [...decision.targets, ...original]
      .filter((anchor) => anchor.kind === "quoted" || anchor.weight >= 0.9)
      .map((anchor) => anchor.term),
  );
  for (const token of query.text.matchAll(/[\p{L}\p{N}_$.-]+/gu)) {
    const term = token[0].toLowerCase();
    const anchor = extractAnchors({ text: token[0], maxAnchors: 1 }).anchors[0];
    if (anchor?.kind === "identifier" && anchor.weight >= 0.85 && anchor.term === term)
      required.add(term);
  }
  return required;
}

function verifiedDefinitionDiscovery(
  evidence: SymbolDiscoveryResult,
  query: RetrievalQuery,
  decision: QueryTargetDecision,
): boolean {
  const verified = evidence.verifiedTerms ?? new Set<string>();
  return (
    evidence.complete === true &&
    evidence.uncertainty.length === 0 &&
    verified.size > 0 &&
    [...requiredDeclarationTargets(query, decision)].every((term) => verified.has(term)) &&
    [...(evidence.observedTerms ?? [])].every((term) => verified.has(term))
  );
}

function finishDefinitionDiscovery(
  args: AssembleGroundedPackInputs,
  evidence: SymbolDiscoveryResult,
  result: AugmentationBudgetResult,
): DefinitionDiscoveryExecution {
  return {
    evidence:
      result.marker === undefined
        ? evidence
        : { ...evidence, uncertainty: [...evidence.uncertainty, result.marker] },
    governor: result.governor,
    verified:
      result.marker === undefined &&
      verifiedDefinitionDiscovery(
        evidence,
        args.input.query,
        args.plan.targetDecision ?? resolveQueryTargetDecision(args.input.query, args.plan.anchors),
      ),
  };
}

async function discoverDefinitionsBeforeGraphs(
  args: AssembleGroundedPackInputs,
): Promise<DefinitionDiscoveryExecution> {
  const {
    input,
    plan,
    rings,
    searchScope,
    fs,
    metadataFs,
    nowMs,
    structuralContexts,
    deadlineAtMs,
    deps,
  } = args;
  const budget = createAugmentationBudgetMeter(plan, rings.governor, nowMs, deadlineAtMs);
  const certifiedPaths = primaryContentPaths(rings);
  const evidence = await symbolFileAtoms(
    {
      ...deterministicEvidenceObservers(args),
      input,
      plan,
      searchScope,
      fs,
      metadataFs,
      nowMs,
      structuralContexts,
      deadlineAtMs,
      budget,
      signal: deps.signal,
      lexicalAtoms: rings.atoms.filter(
        (atom) => certifiedPaths.has(atom.scopePath) && atom.provenance.tool === "repo.searchText",
      ),
    },
    structuralContexts.forLimits(SYMBOL_FILE_SEARCH_LIMITS),
  );
  return finishDefinitionDiscovery(args, evidence, budget.finish(rings.governor));
}

function selectedFileAtom(
  scope: SelectedScope,
  scopePath: string,
  queryFingerprint: string,
  nowMs: () => number,
  line?: number,
): EvidenceAtom {
  const lineRange = line === undefined ? undefined : { startLine: line, endLine: line };
  return {
    schemaVersion: scope.schemaVersion,
    stableId: evidenceAtomStableId({
      scopeId: scope.scopeId,
      scopePath,
      lineRange,
      provenanceKind: "file-listing",
      provenanceTool: "repo.selectedFile",
      queryFingerprint,
    }),
    scopePath,
    lineRange,
    score: 1,
    provenance: {
      kind: "file-listing",
      tool: "repo.selectedFile",
      queryFingerprint,
    },
    redactionState: "redacted",
    emittedAtMs: nowMs(),
    ledgerRef: undefined,
  };
}

function fileExistsInSearchScope(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  scopePath: string,
  existsCache?: FileExistenceCache,
): boolean {
  const cached = existsCache?.files.get(scopePath);
  if (cached !== undefined) return cached;
  const parentScopePath = dirname(scopePath);
  const entryName = basenameScopePath(scopePath);
  const directory = cachedDirectoryEntries(
    searchScope,
    fs,
    parentScopePath,
    PROJECT_METADATA_FILENAMES.length,
    existsCache,
  );
  const entry = directory.entries.find((candidate) => candidate.name === entryName);
  if (entry === undefined) {
    const exists =
      directory.status === "complete"
        ? false
        : fileExistsByContainedStat(searchScope, fs, scopePath);
    existsCache?.files.set(scopePath, exists);
    return exists;
  }
  // A Dirent is only an enumeration hint. The path may have been replaced after readDir(), and a
  // hard link is reported as an ordinary file, so every positive candidate still needs the shared
  // canonical/stat authority check before it can produce evidence.
  const exists =
    entry.isFile || entry.isSymbolicLink
      ? fileExistsByContainedStat(searchScope, fs, scopePath)
      : false;
  existsCache?.files.set(scopePath, exists);
  return exists;
}

function fileExistsByContainedStat(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  scopePath: string,
): boolean {
  try {
    const contained = canonicalContainedSearchPath(searchScope, fs, scopePath);
    return containedPathIsSafeRegularFile(fs, contained);
  } catch (error) {
    rethrowMetadataCancellation(error);
    return false;
  }
}

function isSafeRegularFile(stat: WorkspaceStat): boolean {
  return (
    stat.isFile &&
    !stat.isSymbolicLink &&
    (stat.hardLinkCount === undefined || stat.hardLinkCount <= 1)
  );
}

function containedPathIsSafeRegularFile(
  fs: WorkspaceFs,
  contained: ContainedSearchPath | undefined,
): boolean {
  return contained === undefined ? false : isSafeRegularFile(fs.stat(contained.path));
}

interface FileExistenceCache {
  readonly files: Map<string, boolean>;
  readonly directories: Map<string, BoundedDirectoryRead>;
  unavailableDirectoryInspections: number;
  readonly metadataCoverageIssues: Map<MetadataCoverageIssue, number>;
  readonly metadataDirectories: Set<string>;
  readonly metadataWildcardBases: Set<string>;
  readonly metadataScopePaths: ReadonlySet<string> | undefined;
  metadataRetention?: MetadataRetention;
}

function createFileExistenceCache(scopePaths?: readonly string[]): FileExistenceCache {
  return {
    files: new Map(),
    directories: new Map(),
    unavailableDirectoryInspections: 0,
    metadataCoverageIssues: new Map(),
    metadataDirectories: new Set(),
    metadataWildcardBases: new Set(),
    metadataScopePaths: scopePaths === undefined ? undefined : new Set(scopePaths),
  };
}

function basenameScopePath(scopePath: string): string {
  const index = scopePath.lastIndexOf("/");
  return index === -1 ? scopePath : scopePath.slice(index + 1);
}

function cachedDirectoryEntries(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  scopePath: string,
  maxEntries: number,
  existsCache?: FileExistenceCache,
): BoundedDirectoryRead {
  const cacheKey = `${maxEntries.toString()}:${scopePath}`;
  const cached = existsCache?.directories.get(cacheKey);
  if (cached !== undefined) return cached;
  const read = safeReadDir(searchScope, fs, scopePath, maxEntries);
  existsCache?.directories.set(cacheKey, read);
  return read;
}

function selectedFileScopeAtoms(
  input: OrchestratorInput,
  searchScope: SearchScope,
  fs: WorkspaceFs,
  nowMs: () => number,
  existsCache?: FileExistenceCache,
  deadlineAtMs?: number,
  signal?: AbortSignal,
): readonly EvidenceAtom[] {
  if (input.scope.explicitConnection !== true || input.scope.kind !== "files") {
    return [];
  }
  const atoms: EvidenceAtom[] = [];
  const seen = new Set<string>();
  const queryFingerprint = selectedFileQueryFingerprint(input.query);
  const guardedFs = cancellationGuardedWorkspaceFs(fs, signal);
  for (const entry of input.scope.relativePaths) {
    throwIfCancelled(signal);
    if (deadlineAtMs !== undefined && nowMs() >= deadlineAtMs) break;
    if (!isValidScopePath(entry, { mustBeRelative: true })) {
      continue;
    }
    const scopePath = entry.replaceAll("\\", "/");
    if (seen.has(scopePath)) {
      continue;
    }
    seen.add(scopePath);
    // Connected documents (supported DOCX/XLSX/PDF, or a known-unsupported document format) are not
    // code-first excerpt files; they are handled exclusively by bounded document extraction (Issue
    // #1285), so they must not also enter the line-window excerpt path here — that would double-count
    // the file and leave an empty, unreadable code excerpt alongside the document evidence/diagnostic.
    if (isConnectedDocumentPath(scopePath)) {
      continue;
    }
    if (fileExistsInSearchScope(searchScope, guardedFs, scopePath, existsCache)) {
      atoms.push(selectedFileAtom(input.scope, scopePath, queryFingerprint, nowMs));
    }
  }
  return atoms;
}

// Accept a candidate injection path once: not already seen, shape-valid, and NOT deny-listed.
// isDenied is re-checked here (not only at the downstream read gate) so a registry manifest pattern
// can never inject a deny-listed/secret path as a score-1 atom; registry patterns are also asserted
// deny-clean in ecosystems.test.ts. Mutates `seen` on acceptance.
function acceptInjectionScopePath(scopePath: string, seen: Set<string>): boolean {
  if (
    seen.has(scopePath) ||
    !isValidScopePath(scopePath, { mustBeRelative: true }) ||
    isDenied(scopePath)
  ) {
    return false;
  }
  seen.add(scopePath);
  return true;
}

async function rootGlobManifestPaths(
  root: string,
  searchScope: SearchScope,
  fs: WorkspaceFs,
  seen: Set<string>,
  control: MetadataTraversalControl,
  maxResults: number,
  existsCache?: FileExistenceCache,
): Promise<readonly string[]> {
  if (!metadataTraversalCanContinue(control)) return [];
  const paths = await canonicalManifestScopePathsInDir(
    root,
    searchScope,
    fs,
    maxResults,
    control,
    existsCache,
    { cacheAbsentNames: true },
  );
  return paths.filter((path) => acceptInjectionScopePath(path, seen));
}

// The request-scoped input set both deterministic metadata passes read, built once per request so
// the guarded fs, the traversal control and the shared existence cache stay in lockstep across
// them instead of being re-threaded positionally into each pass.
interface MetadataDiscoveryInputs {
  readonly metadataSourcePaths?: readonly string[];
  readonly readableScopeManifest?: boolean;
  readonly input: OrchestratorInput;
  readonly intent: RetrievalIntent;
  readonly searchScope: SearchScope;
  readonly fs: WorkspaceFs;
  readonly nowMs: () => number;
  readonly queryFingerprint: string;
  readonly control: MetadataTraversalControl;
  readonly existsCache: FileExistenceCache;
  readonly maxResults: number;
}

// `seen` is added per pass, not shared: each pass de-duplicates injection scope paths within its
// own atom set.
interface MetadataAtomCollectionContext extends MetadataDiscoveryInputs {
  readonly seen: Set<string>;
}

async function projectMetadataRootAtoms(
  root: string,
  context: MetadataAtomCollectionContext,
): Promise<readonly EvidenceAtom[]> {
  const {
    input,
    searchScope,
    fs,
    nowMs,
    queryFingerprint,
    control,
    existsCache,
    seen,
    maxResults,
  } = context;
  const atoms: EvidenceAtom[] = [];
  const globPaths = await rootGlobManifestPaths(
    root,
    searchScope,
    fs,
    seen,
    control,
    maxResults,
    existsCache,
  );
  for (const filename of PROJECT_METADATA_FILENAMES) {
    if (!metadataTraversalCanContinue(control)) break;
    const scopePath = joinScopePath(root, filename);
    if (
      isAdmittedMetadataPath(scopePath, searchScope, existsCache) &&
      (globPaths.includes(scopePath) || acceptInjectionScopePath(scopePath, seen)) &&
      fileExistsInSearchScope(searchScope, fs, scopePath, existsCache)
    ) {
      existsCache.metadataRetention?.observeRootFallback(scopePath);
      atoms.push(metadataAtom(input.scope, scopePath, queryFingerprint, nowMs));
    }
  }
  for (const scopePath of globPaths.filter(
    (path) => !atoms.some((atom) => atom.scopePath === path),
  )) {
    atoms.push(metadataAtom(input.scope, scopePath, queryFingerprint, nowMs));
  }
  return atoms;
}

async function workspacePackageMetadataAtoms(
  context: MetadataAtomCollectionContext,
): Promise<readonly EvidenceAtom[]> {
  const {
    input,
    searchScope,
    fs,
    nowMs,
    queryFingerprint,
    control,
    existsCache,
    seen,
    maxResults,
  } = context;
  const atoms: EvidenceAtom[] = [];
  for (const scopePath of await workspacePackageManifestPaths(
    input,
    searchScope,
    fs,
    control,
    maxResults,
    existsCache,
  )) {
    if (!metadataTraversalCanContinue(control)) break;
    if (acceptInjectionScopePath(scopePath, seen)) {
      atoms.push(metadataAtom(input.scope, scopePath, queryFingerprint, nowMs));
    }
  }
  return atoms;
}

function isAdmittedMetadataSource(path: string, inputs: MetadataDiscoveryInputs): boolean {
  return (
    (isEcosystemSourceFile(path) || isCanonicalMetadataFile(path)) &&
    isAdmittedMetadataPath(path, inputs.searchScope, inputs.existsCache) &&
    fileExistsByContainedStat(inputs.searchScope, inputs.fs, path)
  );
}

function projectMetadataRoots(inputs: MetadataDiscoveryInputs): readonly string[] {
  const roots = new Set(metadataRootsForScope(inputs.input.scope));
  const query = extractRetrievalChannels(inputs.input.query.text, 8).questionText;
  if (!requestsDependencyMetadata(query)) return [...roots];
  for (const path of inputs.metadataSourcePaths ?? []) {
    if (!isAdmittedMetadataSource(path, inputs)) continue;
    let root = dirname(path);
    while (
      root.length > 0 &&
      isAdmittedMetadataPath(root, inputs.searchScope, inputs.existsCache)
    ) {
      roots.add(root);
      root = dirname(root);
    }
  }
  return [...roots].sort((left, right) => left.localeCompare(right));
}

async function projectMetadataAtoms(
  inputs: MetadataDiscoveryInputs,
): Promise<readonly EvidenceAtom[]> {
  const { input, intent, control } = inputs;
  if (
    (!wantsProjectMetadata(input, intent) && inputs.readableScopeManifest !== true) ||
    !metadataTraversalCanContinue(control)
  ) {
    return [];
  }
  const context: MetadataAtomCollectionContext = { ...inputs, seen: new Set<string>() };
  const roots = projectMetadataRoots(inputs);
  const retained = new MetadataRetention(
    inputs.maxResults,
    MAX_OMITTED_CONTEXT_ENTRIES,
    roots,
    PROJECT_METADATA_FILENAMES,
  );
  inputs.existsCache.metadataRetention = retained;
  // One root at a time: the traversal records what it retains, its atoms are not used here.
  for (const root of roots) {
    if (!metadataTraversalCanContinue(control)) break;
    await projectMetadataRootAtoms(root, context); // NOSONAR typescript:S9382 -- one root at a time: retention and the stop check follow the previous root
  }
  await workspacePackageMetadataAtoms(context);
  return retained
    .retainedPaths()
    .map((path) => metadataAtom(input.scope, path, inputs.queryFingerprint, inputs.nowMs));
}

function repositoryOverviewAtoms(inputs: MetadataDiscoveryInputs): readonly EvidenceAtom[] {
  const { input, intent, searchScope, fs, nowMs, queryFingerprint, control, existsCache } = inputs;
  if (!wantsRepositoryOverview(intent) || !metadataTraversalCanContinue(control)) {
    return [];
  }
  const atoms: EvidenceAtom[] = [];
  const seen = new Set<string>();
  for (const root of metadataRootsForScope(input.scope)) {
    if (!metadataTraversalCanContinue(control)) break;
    for (const filename of REPOSITORY_OVERVIEW_FILENAMES) {
      if (!metadataTraversalCanContinue(control)) break;
      const scopePath = joinScopePath(root, filename);
      if (
        acceptInjectionScopePath(scopePath, seen) &&
        fileExistsInSearchScope(searchScope, fs, scopePath, existsCache)
      ) {
        atoms.push(overviewAtom(input.scope, scopePath, queryFingerprint, nowMs));
      }
    }
  }
  return atoms;
}

interface DeterministicContextEvidence {
  readonly contextualDefinitionSeedCount?: number | undefined;
  readonly routeCoverage?: RouteTraceCoverage | undefined;
  readonly metadataRetention?: MetadataRetentionObservation | undefined;
  readonly atoms: readonly EvidenceAtom[];
  readonly uncertainty: readonly UncertaintyMarker[];
  readonly omitted?: readonly OmittedContextEntry[];
}

function mergeDeterministicEvidence(
  sources: readonly DeterministicContextEvidence[],
): DeterministicContextEvidence {
  return {
    metadataRetention: sources.find((source) => source.metadataRetention !== undefined)
      ?.metadataRetention,
    atoms: sources.flatMap((source) => source.atoms),
    uncertainty: sources.flatMap((source) => source.uncertainty),
    omitted: sources.flatMap((source) => source.omitted ?? []),
  };
}

function metadataDirectoryCoverageUncertainty(
  cache: FileExistenceCache,
  nowMs: number,
): readonly UncertaintyMarker[] {
  const markers: UncertaintyMarker[] = [];
  if (cache.unavailableDirectoryInspections > 0) {
    markers.push({
      kind: "scope-incomplete",
      claim:
        `project metadata discovery could not enumerate ` +
        `${String(cache.unavailableDirectoryInspections)} directory inspection(s); ` +
        `exact manifest probes were used but glob manifests may be missing`,
      impactedAtomIds: [],
      emittedAtMs: nowMs,
    });
  }
  return markers;
}

function metadataManifestCoverageUncertainty(
  cache: FileExistenceCache,
  nowMs: number,
): readonly UncertaintyMarker[] {
  if (cache.metadataCoverageIssues.size === 0) return [];
  const issueCounts = [...cache.metadataCoverageIssues]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([issue, count]) => `${issue}:${String(count)}`)
    .join(",");
  return [
    {
      kind: "scope-incomplete",
      claim:
        `project metadata discovery skipped bounded or unsupported workspace metadata ` +
        `(reasons=${issueCounts}); workspace package manifests may be missing`,
      impactedAtomIds: [],
      emittedAtMs: nowMs,
    },
  ];
}

async function deterministicMetadataEvidence(
  inputs: DeterministicContextInputs,
): Promise<DeterministicContextEvidence> {
  const {
    input,
    plan,
    searchScope,
    metadataFs: fs,
    nowMs,
    signal,
    deadlineAtMs,
    recordMetadataUnavailable: recordUnavailable,
  } = inputs;
  const control: MetadataTraversalControl = { signal, nowMs, deadlineAtMs, recordUnavailable };
  const existsCache = createFileExistenceCache(input.scope.relativePaths);
  const discovery: MetadataDiscoveryInputs = {
    ...(inputs.metadataSourcePaths === undefined
      ? {}
      : { metadataSourcePaths: inputs.metadataSourcePaths }),
    ...(inputs.readableScopeManifest === true ? { readableScopeManifest: true } : {}),
    input,
    intent: plan.retrievalIntent,
    searchScope,
    fs: metadataTraversalFs(fs, control),
    nowMs,
    queryFingerprint: projectMetadataQueryFingerprint(input.query),
    control,
    existsCache,
    maxResults: plan.budget.filesReadMax ?? input.query.maxResults,
  };
  const atoms = [...(await projectMetadataAtoms(discovery)), ...repositoryOverviewAtoms(discovery)];
  const emittedAtMs = nowMs();
  return {
    atoms,
    omitted: metadataRetentionOmissions(existsCache, emittedAtMs),
    metadataRetention: existsCache.metadataRetention?.observation(),
    uncertainty: [
      ...metadataDirectoryCoverageUncertainty(existsCache, emittedAtMs),
      ...metadataManifestCoverageUncertainty(existsCache, emittedAtMs),
      ...metadataRetentionUncertainty(existsCache, emittedAtMs),
    ],
  };
}

function metadataRetentionOmissions(
  cache: FileExistenceCache,
  nowMs: number,
): readonly OmittedContextEntry[] {
  return (cache.metadataRetention?.omittedPaths() ?? []).map((scopePath) => ({
    scopePath,
    reason: "budget-exhausted",
    omittedAtMs: nowMs,
  }));
}

function metadataRetentionUncertainty(
  cache: FileExistenceCache,
  nowMs: number,
): readonly UncertaintyMarker[] {
  const count = cache.metadataRetention?.discardedCount ?? 0;
  return count === 0
    ? []
    : [
        {
          kind: "budget-clipped",
          claim:
            `project metadata retention omitted ${String(count)} observed manifest candidates; ` +
            `canonical omission paths are bounded representative details, not an unfinished traversal`,
          impactedAtomIds: [],
          emittedAtMs: nowMs,
        },
      ];
}

type ParallelDeterministicEvidence = readonly [
  DeterministicContextEvidence,
  DeterministicContextEvidence,
];

// The one request-scoped input set every deterministic-evidence step reads, kept as a single value
// so the shared members stay in lockstep across the collect/metadata/merge chain instead of being
// re-threaded positionally at each hop.
interface DeterministicContextInputs {
  readonly metadataSourcePaths?: readonly string[];
  readonly readableScopeManifest?: boolean;
  readonly recordSymbolReadFailure: SymbolReadFailureObserver;
  readonly recordMetadataUnavailable: MetadataFailureObserver;
  readonly lexicalAtoms?: readonly EvidenceAtom[];
  readonly symbolDiscovery?: SymbolDiscoveryResult | undefined;
  readonly skipOptionalTrace?: boolean;
  readonly input: OrchestratorInput;
  readonly plan: ExplorationPlan;
  readonly searchScope: SearchScope;
  readonly fs: WorkspaceFs;
  // The request's plain, unwrapped fs — used only for project-metadata discovery (#3347 P1), which
  // is not bound to `structuralContexts` and must keep making its own real, individually observable
  // reads rather than the ring-retrieval discovery cache `fs` may carry.
  readonly metadataFs: WorkspaceFs;
  readonly nowMs: () => number;
  readonly signal: AbortSignal | undefined;
  readonly structuralContexts: StructuralRequestContextPool;
  readonly deadlineAtMs: number;
  readonly budget: AugmentationBudgetMeter;
}

async function collectParallelDeterministicEvidence(
  inputs: DeterministicContextInputs,
  fileSearchContext: StructuralAdapterRequestContext,
  traceContext: StructuralAdapterRequestContext,
): Promise<ParallelDeterministicEvidence> {
  const controller = new AbortController();
  const signal = parallelStageSignal(controller, inputs.signal);
  const { input, plan, searchScope, fs, nowMs, deadlineAtMs, budget } = inputs;
  const pending = [
    inputs.skipOptionalTrace === true
      ? Promise.resolve({ atoms: [], uncertainty: [] })
      : availableStructuralEvidence({ ...inputs, signal }, () =>
          collectFollowSymbolTraceEvidence({
            scope: input.scope,
            query: input.query,
            anchors: planSearchAnchors(plan),
            retrievalIntent: plan.retrievalIntent,
            searchScope,
            fs,
            nowMs,
            signal,
            requestContext: traceContext,
            deadlineAtMs,
            tryReserveSearchCall: budget.tryReserveSearchCall,
          }),
        ),
    inputs.symbolDiscovery === undefined
      ? symbolFileAtoms({ ...inputs, signal }, fileSearchContext)
      : Promise.resolve({ atoms: [], uncertainty: [] }),
  ] as const;
  return settleParallelStage(Promise.all(pending), pending, controller);
}

// Project metadata streams the admitted filesystem directly, retaining only the accepted evidence
// budget. It does not depend on structural inventories or their filesystem identity binding.
async function deterministicMetadataAtoms(
  inputs: DeterministicContextInputs,
): Promise<DeterministicContextEvidence> {
  return inputs.budget.canContinue()
    ? deterministicMetadataEvidence(inputs)
    : { atoms: [], uncertainty: [] };
}

async function deterministicContextEvidence(
  inputs: DeterministicContextInputs,
): Promise<DeterministicContextEvidence> {
  const fileSearchContext = inputs.structuralContexts.forLimits(SYMBOL_FILE_SEARCH_LIMITS);
  const traceContext = inputs.structuralContexts.forLimits(GROUNDED_TRACE_SEARCH_LIMITS);
  const [traceEvidence, filenameDiscovery] = await collectParallelDeterministicEvidence(
    inputs,
    fileSearchContext,
    traceContext,
  );
  const metadata = await deterministicMetadataAtoms(inputs);
  return mergeDeterministicEvidence([filenameDiscovery, traceEvidence, metadata]);
}

function metadataSourcePathsFor(rings: RingRunSummary): readonly string[] {
  const explicit =
    rings.explicitAdmission?.selections
      .filter((selection) => selection.origin === "query")
      .map((selection) => selection.path) ?? [];
  const observed = rings.atoms
    .filter(
      (atom) =>
        atom.provenance.kind === "lexical-search" &&
        atom.provenance.tool === "repo.searchText" &&
        isCanonicalMetadataFile(atom.scopePath),
    )
    .map((atom) => atom.scopePath);
  return [...new Set([...explicit, ...observed])];
}

async function withDeterministicContextAtoms(
  rings: RingRunSummary,
  inputs: DeterministicContextInputs,
): Promise<RingRunSummary> {
  markAugmentationUsed(rings);
  const deterministic = await deterministicContextEvidence({
    ...inputs,
    metadataSourcePaths: metadataSourcePathsFor(rings),
  });
  if (
    deterministic.atoms.length === 0 &&
    deterministic.uncertainty.length === 0 &&
    (deterministic.omitted?.length ?? 0) === 0 &&
    deterministic.metadataRetention === undefined
  ) {
    return rings;
  }
  return {
    ...rings,
    metadataRetention: deterministic.metadataRetention,
    atoms: [...rings.atoms, ...deterministic.atoms],
    omitted: [...rings.omitted, ...(deterministic.omitted ?? [])],
    uncertainty: [...rings.uncertainty, ...deterministic.uncertainty],
  };
}

function withExplicitScopeAtoms(
  rings: RingRunSummary,
  input: OrchestratorInput,
  searchScope: SearchScope,
  fs: WorkspaceFs,
  nowMs: () => number,
  deadlineAtMs: number,
  signal: AbortSignal | undefined,
): RingRunSummary {
  const selectedAtoms = selectedFileScopeAtoms(
    input,
    searchScope,
    fs,
    nowMs,
    createFileExistenceCache(),
    deadlineAtMs,
    signal,
  );
  return selectedAtoms.length === 0
    ? rings
    : { ...rings, atoms: [...selectedAtoms, ...rings.atoms] };
}

function queryTerms(queryText: string, anchors: readonly SearchAnchor[]): readonly string[] {
  const terms = new Set<string>();
  const loweredQuery = queryText.toLowerCase();
  for (const token of loweredQuery.split(/[^a-z0-9._/-]+/)) {
    if (token.length > 0) {
      terms.add(token);
    }
  }
  for (const anchor of anchors) {
    const lowered = anchor.term.toLowerCase();
    if (lowered.length > 0) {
      terms.add(lowered);
    }
    for (const token of lowered.split(/[^a-z0-9._/-]+/)) {
      if (token.length > 0) {
        terms.add(token);
      }
    }
  }
  return [...terms];
}

function explicitlyTargetsRuntimeArtifact(
  scopePath: string,
  queryText: string,
  anchors: readonly SearchAnchor[],
): boolean {
  if (!isKeikoEvidenceArtifact(scopePath)) {
    return false;
  }
  const loweredQuery = queryText.toLowerCase();
  if (loweredQuery.includes(".keiko") || loweredQuery.includes("evidence artifact")) {
    return true;
  }
  return queryTerms(queryText, anchors).some((term) => scopePath.toLowerCase().includes(term));
}

function explicitlyTargetsLockfile(
  scopePath: string,
  queryText: string,
  anchors: readonly SearchAnchor[],
  dependencyMetadataRequested: boolean,
): boolean {
  if (!isLockfilePath(scopePath)) {
    return false;
  }
  if (dependencyMetadataRequested) return true;
  const path = scopePath.toLowerCase();
  const name = basename(scopePath).toLowerCase();
  return queryTerms(queryText, anchors).some((term) => path === term || name === term);
}

function refineCandidateOrdering(
  kept: readonly CandidateFile[],
  omitted: readonly OmittedContextEntry[],
  query: RetrievalQuery,
  anchors: readonly SearchAnchor[],
  diagnostics: ContextPackDiagnostics | undefined,
  nowMs: number,
  addressedPaths: ReadonlySet<string>,
): CandidateOrdering {
  const { preferred, incidental } = partitionIncidentalCandidates(
    kept,
    query,
    anchors,
    addressedPaths,
  );
  if (preferred.length === 0) return { kept, omitted };
  const nextOmitted = runtimeArtifactOmissions(omitted, incidental, nowMs);
  const priorityPaths = new Set<string>();
  const useSearchOrder = candidateOrderingUsesSearchOrder(query, anchors, diagnostics);
  const orderedPreferred = useSearchOrder
    ? orderPreferredCandidates(preferred, diagnostics, priorityPaths)
    : preferred;
  const distinct = orderDistinctEvidenceCandidates(
    orderedPreferred,
    anchors,
    priorityPaths,
    addressedPaths,
  );
  return {
    rankingObservation: distinct.observation,
    kept: distinct.kept,
    omitted: nextOmitted,
    priorityPaths,
  };
}

function partitionIncidentalCandidates(
  kept: readonly CandidateFile[],
  query: RetrievalQuery,
  anchors: readonly SearchAnchor[],
  addressedPaths: ReadonlySet<string>,
): { readonly preferred: CandidateFile[]; readonly incidental: CandidateFile[] } {
  const queryText = query.text;
  const dependencyMetadataRequested = requestsDependencyMetadata(queryText);
  const preferred: CandidateFile[] = [];
  const lockfiles: CandidateFile[] = [];
  const runtimeArtifacts: CandidateFile[] = [];

  for (const candidate of kept) {
    const scopePath = candidate.scopePath;
    if (
      isKeikoEvidenceArtifact(scopePath) &&
      !explicitlyTargetsRuntimeArtifact(scopePath, queryText, anchors)
    ) {
      runtimeArtifacts.push(candidate);
      continue;
    }
    if (
      isIncidentalLockfile(
        scopePath,
        queryText,
        anchors,
        addressedPaths,
        dependencyMetadataRequested,
      )
    ) {
      lockfiles.push(candidate);
      continue;
    }
    preferred.push(candidate);
  }

  return { preferred, incidental: [...runtimeArtifacts, ...lockfiles] };
}

function isIncidentalLockfile(
  scopePath: string,
  queryText: string,
  anchors: readonly SearchAnchor[],
  addressedPaths: ReadonlySet<string>,
  dependencyMetadataRequested: boolean,
): boolean {
  return (
    isLockfilePath(scopePath) &&
    !addressedPaths.has(scopePath) &&
    (!explicitlyTargetsLockfile(scopePath, queryText, anchors, dependencyMetadataRequested) ||
      !lockfileMatchesAddressedSource(scopePath, addressedPaths))
  );
}

function lockfileMatchesAddressedSource(
  scopePath: string,
  addressedPaths: ReadonlySet<string>,
): boolean {
  const sources = [...addressedPaths].filter(
    (path) => isEcosystemSourceFile(path) || isCanonicalMetadataFile(path),
  );
  const root = dirname(scopePath);
  return sources.length === 0 || root === "" || sources.some((path) => path.startsWith(`${root}/`));
}

function runtimeArtifactOmissions(
  omitted: readonly OmittedContextEntry[],
  artifacts: readonly CandidateFile[],
  nowMs: number,
): readonly OmittedContextEntry[] {
  return [
    ...omitted,
    ...artifacts.map((candidate): OmittedContextEntry => ({
      scopePath: candidate.scopePath,
      reason: "low-relevance",
      omittedAtMs: nowMs,
    })),
  ].sort(compareByScopePath);
}

function candidateOrderingUsesSearchOrder(
  query: RetrievalQuery,
  anchors: readonly SearchAnchor[],
  diagnostics: ContextPackDiagnostics | undefined,
): boolean {
  return (
    queryTargetsRouteImplementation(query.text) ||
    directDefinitionSymbol(query, anchors) !== undefined ||
    (isOrdinaryDocumentLookup(query, false, diagnostics) &&
      anchors.some(
        (anchor) =>
          (anchor.kind === "identifier" || anchor.kind === "quoted") && anchor.weight >= 0.85,
      ))
  );
}

const ROUTE_METHOD_QUERY_RE = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/iu;
const ROUTE_PATH_QUERY_RE = /\/[A-Za-z0-9:_?&=./-]*[A-Za-z0-9_}/-]/u;
const ROUTE_INTENT_QUERY_RE =
  /\b(?:api|endpoint|handler|implement|implements|implemented|route)\b/iu;

function queryTargetsRouteImplementation(queryText: string): boolean {
  return (
    ROUTE_METHOD_QUERY_RE.test(queryText) &&
    ROUTE_PATH_QUERY_RE.test(queryText) &&
    ROUTE_INTENT_QUERY_RE.test(queryText)
  );
}

function orderPreferredCandidates(
  kept: readonly CandidateFile[],
  diagnostics: ContextPackDiagnostics | undefined,
  priorityPaths: Set<string>,
): readonly CandidateFile[] {
  const ranked = diagnostics?.rankedCandidates ?? [];
  if (ranked.length === 0 || kept.length <= 1) {
    return kept;
  }
  const byPath = new Map(kept.map((candidate) => [candidate.scopePath, candidate]));
  const routeCandidate = ranked
    .map((candidate) => byPath.get(candidate.scopePath))
    .find((candidate) => candidate !== undefined);
  if (routeCandidate === undefined) return kept;
  priorityPaths.add(routeCandidate.scopePath);
  return [routeCandidate, ...kept.filter((candidate) => candidate !== routeCandidate)];
}

function groupEvidenceAtomsByPath(
  atoms: readonly EvidenceAtom[],
): ReadonlyMap<string, readonly EvidenceAtom[]> {
  const grouped = new Map<string, EvidenceAtom[]>();
  for (const atom of atoms) {
    const existing = grouped.get(atom.scopePath);
    if (existing === undefined) {
      grouped.set(atom.scopePath, [atom]);
    } else {
      existing.push(atom);
    }
  }
  return grouped;
}

function referenceTargetMatchesRange(
  atom: EvidenceAtom,
  edge: NonNullable<EvidenceAtom["edge"]>,
): boolean {
  const range = atom.lineRange;
  return (
    range !== undefined &&
    edge.target.scopePath === atom.scopePath &&
    edge.target.lineRange?.startLine === range.startLine &&
    edge.target.lineRange.endLine === range.endLine &&
    edge.target.symbol !== undefined &&
    edge.source.lineRange !== undefined
  );
}

function exactReferenceDefinitionRange(atom: EvidenceAtom): boolean {
  return (
    atom.provenance.tool === "discovered-symbol-definition" &&
    atom.edge?.kind === "reference" &&
    atom.edge.confidence === "resolved" &&
    referenceTargetMatchesRange(atom, atom.edge)
  );
}

function discoveredDefinitionContextAfter(atom: EvidenceAtom): number {
  return exactReferenceDefinitionRange(atom) ? 0 : DISCOVERED_DEFINITION_CONTEXT_AFTER;
}

function lineWindowForAtom(atom: EvidenceAtom): LineWindow {
  const range = atom.lineRange;
  if (range === undefined) {
    return DEFAULT_EXCERPT_WINDOW;
  }
  const isDiscoveredDefinition = tracePriority(atom) === 2;
  const addSingleLineContext =
    range.startLine === range.endLine &&
    atom.provenance.kind !== "semantic-search" &&
    atom.provenance.kind !== "model-rerank";
  let contextBefore: number;
  let contextAfter: number;
  if (isDiscoveredDefinition) {
    contextBefore = 0;
    contextAfter = discoveredDefinitionContextAfter(atom);
  } else {
    const surroundingContext = addSingleLineContext ? SINGLE_LINE_EXCERPT_CONTEXT_LINES : 0;
    contextBefore = surroundingContext;
    contextAfter = surroundingContext;
  }
  return {
    startLine: Math.max(1, range.startLine - contextBefore),
    endLine: range.endLine + contextAfter,
  };
}

function mergeLineWindows(windows: readonly LineWindow[]): readonly LineWindow[] {
  const sorted = [...windows].sort((a, b) =>
    a.startLine === b.startLine ? a.endLine - b.endLine : a.startLine - b.startLine,
  );
  const merged: LineWindow[] = [];
  for (const window of sorted) {
    const previous = merged.at(-1);
    if (previous === undefined || window.startLine > previous.endLine + 1) {
      merged.push(window);
      continue;
    }
    merged[merged.length - 1] = {
      startLine: previous.startLine,
      endLine: Math.max(previous.endLine, window.endLine),
    };
  }
  return merged;
}

function windowContainsAtom(window: LineWindow, atom: EvidenceAtom): boolean {
  const range = atom.lineRange;
  return (
    range === undefined || (window.startLine <= range.startLine && window.endLine >= range.endLine)
  );
}

interface ExcerptWindowStrength {
  readonly tracePriority: number;
  readonly score: number;
}

function mergedPriorityWindows(atoms: readonly EvidenceAtom[]): readonly LineWindow[] {
  const surrounding = mergeLineWindows(atoms.map(lineWindowForAtom));
  const registrations = atoms.flatMap((atom) => {
    const range = atom.lineRange;
    return atom.provenance.kind === "structural" &&
      atom.provenance.tool === "endpoint-contract-server-route" &&
      range !== undefined
      ? [range, lineWindowForAtom(atom)]
      : [];
  });
  if (registrations.length === 0) return surrounding;
  return [...atomicCoverageWindows(surrounding, registrations, atoms)].sort(
    (a, b) => a.startLine - b.startLine,
  );
}

function mergeWindowsByTracePriority(atomsForPath: readonly EvidenceAtom[]): readonly LineWindow[] {
  let selected: readonly LineWindow[] = [];
  for (const priority of [2, 1, 0]) {
    const windows = mergedPriorityWindows(
      atomsForPath.filter((atom) => tracePriority(atom) === priority),
    );
    selected = selected
      .concat(nonOverlappingExcerptWindows(windows, selected))
      .sort((a, b) => a.startLine - b.startLine);
  }
  return selected;
}

function nonOverlappingExcerptWindows(
  windows: readonly LineWindow[],
  selected: readonly LineWindow[],
): readonly LineWindow[] {
  const retained: LineWindow[] = [];
  let index = 0;
  for (const window of windows) {
    while ((selected[index]?.endLine ?? Infinity) < window.startLine) index += 1;
    retained.push(...uncoveredExcerptSegments(window, selected, index));
  }
  return retained;
}

function uncoveredExcerptSegments(
  window: LineWindow,
  selected: readonly LineWindow[],
  firstOverlap: number,
): readonly LineWindow[] {
  const retained: LineWindow[] = [];
  let startLine = window.startLine;
  for (let index = firstOverlap; index < selected.length; index += 1) {
    const covered = selected[index];
    if (covered === undefined || covered.startLine > window.endLine) break;
    if (covered.startLine > startLine) retained.push({ startLine, endLine: covered.startLine - 1 });
    startLine = Math.max(startLine, covered.endLine + 1);
    if (startLine > window.endLine) return retained;
  }
  if (startLine <= window.endLine) retained.push({ startLine, endLine: window.endLine });
  return retained;
}

function strongerExcerptWindow(
  candidate: ExcerptWindowStrength,
  current: ExcerptWindowStrength | undefined,
): ExcerptWindowStrength {
  if (current === undefined) return candidate;
  if (candidate.tracePriority !== current.tracePriority) {
    return candidate.tracePriority > current.tracePriority ? candidate : current;
  }
  return candidate.score > current.score ? candidate : current;
}

function windowIndexContainingLine(windows: readonly LineWindow[], line: number): number {
  let low = 0;
  let high = windows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((windows[middle]?.startLine ?? Infinity) <= line) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function retainOverlappingWindowStrength(
  windows: readonly LineWindow[],
  strengths: (ExcerptWindowStrength | undefined)[],
  range: LineWindow,
  strength: ExcerptWindowStrength,
): void {
  const first = Math.max(0, windowIndexContainingLine(windows, range.startLine));
  for (let index = first; index < windows.length; index += 1) {
    const window = windows[index];
    if (window === undefined || window.startLine > range.endLine) break;
    if (window.endLine >= range.startLine)
      strengths[index] = strongerExcerptWindow(strength, strengths[index]);
  }
}

function rankedExcerptWindows(
  windows: readonly LineWindow[],
  atoms: readonly EvidenceAtom[],
): readonly LineWindow[] {
  const sorted = [...windows].sort((a, b) => a.startLine - b.startLine);
  const strengths = sorted.map((): ExcerptWindowStrength | undefined => undefined);
  let unlocated: ExcerptWindowStrength = { tracePriority: 0, score: 0 };
  for (const atom of atoms) {
    const strength = { tracePriority: tracePriority(atom), score: atom.score };
    const range = atom.lineRange;
    if (range === undefined) {
      unlocated = strongerExcerptWindow(strength, unlocated);
      continue;
    }
    retainOverlappingWindowStrength(sorted, strengths, range, strength);
  }
  return sorted
    .map((window, index) => ({
      window,
      strength: strengths[index] ?? unlocated,
    }))
    .sort(
      (a, b) =>
        b.strength.tracePriority - a.strength.tracePriority ||
        b.strength.score - a.strength.score ||
        a.window.startLine - b.window.startLine,
    )
    .map(({ window }) => window);
}

interface ExcerptWindowSelection {
  readonly windows: readonly LineWindow[];
  readonly omittedWindowCount: number;
  readonly coverageApplied?: boolean | undefined;
  readonly ordinaryWindows?: readonly LineWindow[] | undefined;
  readonly deferredDefinitionRangeCount?: number | undefined;
  readonly fundedWindows?: readonly LineWindow[] | undefined;
  readonly definitionWindows?: readonly LineWindow[] | undefined;
}

interface RouteCoverageReadPlan {
  readonly requestedStaticCallCycleCount: number;
  readonly plannedStaticCallCycleCount: number;
  readonly paths: readonly string[];
  readonly eligiblePaths: ReadonlySet<string>;
  readonly entries: ReadonlyMap<string, readonly RouteCoverageReadWindow[]>;
  readonly reserves: ReadonlyMap<string, number>;
}

interface RouteCoverageReadWindow {
  readonly entry: RouteTraceCoverageEntry;
  readonly lineRange: LineWindow;
  readonly observedLines: RouteTraceCoverageEntry["observedLines"];
  readonly observedBytes: number;
  readonly fullBody: boolean;
}

function sameCoverageLocation(candidate: EvidenceAtom, certified: EvidenceAtom): boolean {
  return (
    candidate.stableId === certified.stableId &&
    candidate.scopePath === certified.scopePath &&
    candidate.provenance.queryFingerprint === certified.provenance.queryFingerprint &&
    candidate.provenance.tool === certified.provenance.tool &&
    candidate.lineRange?.startLine === certified.lineRange?.startLine &&
    candidate.lineRange?.endLine === certified.lineRange?.endLine
  );
}

function selectedCoverageEntries(inputs: ExcerptInputs): readonly RouteTraceCoverageEntry[] {
  const coverage = inputs.routeCoverage;
  if (coverage?.matches(inputs.searchScope, inputs.fs) !== true) return [];
  const selected = new Map(
    [...inputs.atomsByPath.values()].flatMap((atoms) => atoms.map((atom) => [atom.stableId, atom])),
  );
  return coverage.entries.filter((entry) => {
    const atom = selected.get(entry.atom.stableId);
    if (atom === undefined || !sameCoverageLocation(atom, entry.atom)) return false;
    return coverage.isCurrent(entry.atom);
  });
}

function connectedCoverageChain(
  entry: RouteTraceCoverageEntry,
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
): readonly RouteTraceCoverageEntry[] {
  const chain: RouteTraceCoverageEntry[] = [];
  const seen = new Set<string>();
  let current: RouteTraceCoverageEntry | undefined = entry;
  while (current !== undefined && !seen.has(current.definitionIdentity)) {
    seen.add(current.definitionIdentity);
    chain.push(current);
    if (current.parentIdentity === undefined) return chain.reverse();
    current = byIdentity.get(current.parentIdentity);
  }
  return [];
}

interface CoverageAdmission {
  windows: Map<string, readonly RouteCoverageReadWindow[]>;
  bytes: number;
  readonly targets: Set<string>;
}

interface CoverageQueueOpportunity {
  remainingBytes: number;
}

function fairCoverageEntries(
  entries: readonly RouteTraceCoverageEntry[],
  totalBytes: number,
  inputs: ExcerptInputs,
): readonly RouteCoverageReadWindow[] {
  const byIdentity = new Map(entries.map((entry) => [entry.definitionIdentity, entry]));
  const targets = relevantCoverageTargets(entries, byIdentity);
  const opportunities = coverageQueueOpportunities(entries, byIdentity, totalBytes);
  const state: CoverageAdmission = { windows: new Map(), bytes: 0, targets: new Set() };
  for (const entry of targets) {
    const opportunity = opportunities.get(entry.definitionIdentity);
    if (opportunity === undefined) continue;
    const previousBytes = state.bytes;
    if (
      admitCoverageTarget(entry, byIdentity, state, totalBytes, inputs, opportunity.remainingBytes)
    ) {
      opportunity.remainingBytes -= state.bytes - previousBytes;
    }
  }
  const baseline = copyCoverageAdmission(state);
  admitSharedCoverageEntries(entries, targets, byIdentity, baseline, totalBytes, inputs);
  const cycles = requestedCoverageCycles(inputs, byIdentity);
  if (cycles.every((cycle) => retainedCoverageCycle(cycle, baseline)))
    return [...baseline.windows.values()].flat();
  admitRequestedCoverageCycles(cycles, byIdentity, state, totalBytes, inputs);
  if (!improvesCoverageCycles(cycles, baseline, state))
    return [...baseline.windows.values()].flat();
  admitSharedCoverageEntries(entries, targets, byIdentity, state, totalBytes, inputs);
  return [...state.windows.values()].flat();
}

function requestedCoverageCycles(
  inputs: ExcerptInputs,
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
): readonly (readonly string[])[] {
  const query = inputs.query;
  if (query?.kind !== "natural-language" || !hasRecursiveTraversalQuery(query.text)) return [];
  return (inputs.routeCoverage?.ownedCycles ?? []).filter(
    (cycle) => cycle.length > 0 && cycle.every((identity) => byIdentity.has(identity)),
  );
}

function retainedCoverageCycle(cycle: readonly string[], state: CoverageAdmission): boolean {
  return cycle.every((identity) => state.targets.has(identity));
}

function improvesCoverageCycles(
  cycles: readonly (readonly string[])[],
  baseline: CoverageAdmission,
  proposal: CoverageAdmission,
): boolean {
  return (
    cycles.every(
      (cycle) => !retainedCoverageCycle(cycle, baseline) || retainedCoverageCycle(cycle, proposal),
    ) &&
    cycles.some(
      (cycle) => !retainedCoverageCycle(cycle, baseline) && retainedCoverageCycle(cycle, proposal),
    )
  );
}

function admitRequestedCoverageCycles(
  cycles: readonly (readonly string[])[],
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
  state: CoverageAdmission,
  totalBytes: number,
  inputs: ExcerptInputs,
): void {
  for (const cycle of cycles) {
    const proposal = copyCoverageAdmission(state);
    const admitted = cycle.every((identity) => {
      const entry = byIdentity.get(identity);
      return (
        entry !== undefined && admitCoverageTarget(entry, byIdentity, proposal, totalBytes, inputs)
      );
    });
    if (admitted) publishCoverageAdmission(state, proposal);
  }
}

interface CoverageOwnedAdmission {
  readonly state: CoverageAdmission;
  readonly ownedProgress: boolean;
}

interface CoverageFairAdmission {
  readonly state: CoverageAdmission;
  readonly pendingFileRetained: boolean;
  readonly pendingFileEligible: boolean;
  readonly firstFairJoint?: CoverageAdmission;
  readonly sourceTurnRetained?: boolean;
}

interface SharedCoverageAdmission {
  readonly byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>;
  readonly byPath: ReadonlyMap<string, readonly RouteTraceCoverageEntry[]>;
  readonly rankedTargets: readonly RouteTraceCoverageEntry[];
  readonly fairTargets: readonly RouteTraceCoverageEntry[];
  readonly ownedChildren: ReadonlyMap<string, readonly RouteTraceCoverageEntry[]>;
  readonly state: CoverageAdmission;
  readonly totalBytes: number;
  readonly inputs: ExcerptInputs;
}

function admitSharedCoverageEntries(
  entries: readonly RouteTraceCoverageEntry[],
  targets: readonly RouteTraceCoverageEntry[],
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
  state: CoverageAdmission,
  totalBytes: number,
  inputs: ExcerptInputs,
): void {
  const ranked = sharedCoverageTargets(entries, byIdentity);
  const byPath = new Map(
    coverageTargetsByPath(connectedCoverageOrder(entries)).flatMap((queue) => {
      const path = queue[0]?.atom.scopePath;
      return path === undefined ? [] : [[path, queue] as const];
    }),
  );
  const ownedChildren = ownedCoverageChildren(entries, byIdentity);
  const admission = {
    byIdentity,
    byPath,
    rankedTargets: ranked,
    fairTargets: targets,
    ownedChildren,
    state,
    totalBytes,
    inputs,
  };
  for (const entry of ranked) admitSharedCoveragePrefix(entry, targets, admission);
  for (const entry of targets) {
    if (!state.targets.has(entry.definitionIdentity))
      admitSharedCoveragePrefix(undefined, [entry], admission);
  }
}

function copyCoverageAdmission(state: CoverageAdmission): CoverageAdmission {
  return { windows: new Map(state.windows), bytes: state.bytes, targets: new Set(state.targets) };
}

function ownedCoverageChildren(
  entries: readonly RouteTraceCoverageEntry[],
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
): ReadonlyMap<string, readonly RouteTraceCoverageEntry[]> {
  const children = new Map<string, RouteTraceCoverageEntry[]>();
  for (const entry of connectedCoverageOrder(entries)) {
    const witness = entry.parentWitness;
    if (
      witness?.ownedSourceCall !== true ||
      witness.parentIdentity !== entry.parentIdentity ||
      witness.targetIdentity !== entry.definitionIdentity ||
      !byIdentity.has(witness.parentIdentity)
    )
      continue;
    const targets = children.get(witness.parentIdentity) ?? [];
    targets.push(entry);
    children.set(witness.parentIdentity, targets);
  }
  return children;
}

function coverageAdmissionWithOwnedContinuation(
  state: CoverageAdmission,
  entry: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
  minimumScore: number,
  ranked?: RouteTraceCoverageEntry,
): CoverageOwnedAdmission {
  let selected = state;
  let parent = entry;
  let ownedProgress = false;
  const seen = new Set([entry.definitionIdentity]);
  let threshold = ownedCoverageInitialThreshold(entry, admission, minimumScore, state);
  let requireBranch = true;
  for (;;) {
    const next = nextOwnedCoverageContinuation(
      selected,
      parent,
      seen,
      admission,
      threshold,
      requireBranch,
    );
    if (next === undefined) return { state: selected, ownedProgress };
    if (next.entry.atom.score < minimumScore) {
      const competing = coverageAdmissionWithCompetingCoverageTarget(
        selected,
        ranked,
        admission,
        minimumScore,
      );
      if (competing !== undefined) return { state: competing, ownedProgress };
    }
    selected = next.state;
    ownedProgress = true;
    parent = next.entry;
    threshold = undefined;
    requireBranch = false;
  }
}

function coverageAdmissionWithCompetingCoverageTarget(
  state: CoverageAdmission,
  ranked: RouteTraceCoverageEntry | undefined,
  admission: SharedCoverageAdmission,
  minimumScore: number,
): CoverageAdmission | undefined {
  if (ranked === undefined) return undefined;
  for (const entry of admission.rankedTargets) {
    if (entry.atom.score < minimumScore || state.targets.has(entry.definitionIdentity)) continue;
    const candidate = coverageAdmissionWithTarget(state, entry, admission);
    if (candidate === undefined) continue;
    return coverageAdmissionWithCompetingTargetOpportunity(
      state,
      candidate,
      entry,
      ranked,
      admission,
      minimumScore,
    );
  }
  return undefined;
}

function coverageAdmissionWithCompetingTargetOpportunity(
  state: CoverageAdmission,
  candidate: CoverageAdmission,
  entry: RouteTraceCoverageEntry,
  ranked: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
  minimumScore: number,
): CoverageAdmission {
  const canonical = coverageAdmissionWithCompetingCoveragePrefix(candidate, entry, admission);
  const joint =
    coverageAdmissionWithPendingFairTarget(canonical, ranked, admission, entry.atom.score, entry) ??
    coverageAdmissionWithPendingFairTarget(canonical, ranked, admission, minimumScore, entry);
  if (joint !== undefined) return joint;
  const head = admission.byPath.get(entry.atom.scopePath)?.[0];
  if (head !== undefined && admission.state.targets.has(head.definitionIdentity)) {
    const pending = coverageAdmissionWithPendingFairTarget(state, ranked, admission, minimumScore);
    if (pending !== undefined) return pending;
  }
  return canonical;
}

function coverageAdmissionWithPendingFairTarget(
  state: CoverageAdmission,
  ranked: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
  minimumScore: number,
  canonical?: RouteTraceCoverageEntry,
): CoverageAdmission | undefined {
  for (const entry of sharedCoverageFairTargets(ranked, admission.fairTargets, admission)) {
    if (entry.atom.score < minimumScore) continue;
    if (state.targets.has(entry.definitionIdentity)) {
      if (entry.atom.scopePath === canonical?.atom.scopePath) continue;
      const continuation = coverageAdmissionWithLiveFullFairTarget(state, entry, admission);
      if (continuation !== undefined) return continuation;
      continue;
    }
    const candidate = coverageAdmissionWithFreshPendingFairTarget(
      state,
      entry,
      admission,
      canonical,
    );
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function coverageAdmissionWithFreshPendingFairTarget(
  state: CoverageAdmission,
  entry: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
  canonical: RouteTraceCoverageEntry | undefined,
): CoverageAdmission | undefined {
  const head = admission.byPath.get(entry.atom.scopePath)?.[0];
  if (
    canonical !== undefined &&
    (entry.atom.scopePath === canonical.atom.scopePath ||
      (head !== undefined && state.targets.has(head.definitionIdentity)))
  )
    return undefined;
  const candidate = coverageAdmissionWithTarget(state, entry, admission);
  return candidate === undefined
    ? undefined
    : coverageAdmissionWithCompetingCoveragePrefix(candidate, entry, admission);
}

function coverageAdmissionWithLiveFullFairTarget(
  state: CoverageAdmission,
  entry: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
): CoverageAdmission | undefined {
  if (!admission.state.targets.has(entry.definitionIdentity)) return undefined;
  const continuation = coverageAdmissionWithOwnedContinuation(
    state,
    entry,
    admission,
    coverageFileHeadScore(entry, admission),
  );
  return continuation.ownedProgress ? continuation.state : undefined;
}

function coverageAdmissionWithCompetingCoveragePrefix(
  state: CoverageAdmission,
  entry: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
): CoverageAdmission {
  let selected = state;
  for (const target of sharedCoveragePrefix(entry, admission)) {
    if (selected.targets.has(target.definitionIdentity)) continue;
    selected = coverageAdmissionWithTarget(selected, target, admission) ?? selected;
  }
  return selected;
}

function ownedCoverageInitialThreshold(
  entry: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
  minimumScore: number,
  state: CoverageAdmission = admission.state,
): number | undefined {
  return state.targets.has(entry.definitionIdentity) &&
    canStartOwnedCoverageContinuation(entry, minimumScore, admission)
    ? undefined
    : minimumScore;
}

function nextOwnedCoverageContinuation(
  state: CoverageAdmission,
  parent: RouteTraceCoverageEntry,
  seen: Set<string>,
  admission: SharedCoverageAdmission,
  minimumScore: number | undefined,
  requireBranch: boolean,
): { readonly state: CoverageAdmission; readonly entry: RouteTraceCoverageEntry } | undefined {
  const pending = ownedCoverageContinuationChildren(parent, minimumScore, admission).reverse();
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === undefined) continue;
    const { entry, minimumScore: threshold } = next;
    if (seen.has(entry.definitionIdentity)) continue;
    seen.add(entry.definitionIdentity);
    if (state.targets.has(entry.definitionIdentity)) {
      const nextThreshold = canStartOwnedCoverageContinuation(entry, threshold, admission)
        ? undefined
        : threshold;
      pending.push(...ownedCoverageContinuationChildren(entry, nextThreshold, admission).reverse());
      continue;
    }
    if (!canStartOwnedCoverageContinuation(entry, threshold, admission, requireBranch)) continue;
    const candidate = coverageAdmissionWithTarget(state, entry, admission);
    if (candidate !== undefined) return { state: candidate, entry };
  }
  return undefined;
}

function ownedCoverageContinuationChildren(
  parent: RouteTraceCoverageEntry,
  minimumScore: number | undefined,
  admission: SharedCoverageAdmission,
): { readonly entry: RouteTraceCoverageEntry; readonly minimumScore: number | undefined }[] {
  return (admission.ownedChildren.get(parent.definitionIdentity) ?? []).map((entry) => ({
    entry,
    minimumScore,
  }));
}

function canStartOwnedCoverageContinuation(
  entry: RouteTraceCoverageEntry,
  minimumScore: number | undefined,
  admission: SharedCoverageAdmission,
  requireBranch = true,
): boolean {
  return (
    (minimumScore === undefined || entry.atom.score >= minimumScore) &&
    (!requireBranch || (admission.ownedChildren.get(entry.definitionIdentity)?.length ?? 0) > 0)
  );
}

function coverageAdmissionWithTarget(
  state: CoverageAdmission,
  entry: RouteTraceCoverageEntry | undefined,
  admission: SharedCoverageAdmission,
): CoverageAdmission | undefined {
  const candidate = copyCoverageAdmission(state);
  if (
    entry !== undefined &&
    !admitCoverageTarget(
      entry,
      admission.byIdentity,
      candidate,
      admission.totalBytes,
      admission.inputs,
    )
  )
    return undefined;
  return candidate;
}

function sharedCoveragePrefix(
  ranked: RouteTraceCoverageEntry | undefined,
  admission: SharedCoverageAdmission,
): readonly RouteTraceCoverageEntry[] {
  if (ranked === undefined) return [];
  return (admission.byPath.get(ranked.atom.scopePath) ?? []).filter(
    (entry) => entry.atom.score >= ranked.atom.score,
  );
}

function coverageAdmissionWithFairTarget(
  state: CoverageAdmission,
  targets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
  ranked?: RouteTraceCoverageEntry,
  pendingFileEligible = true,
): CoverageFairAdmission | undefined {
  for (const entry of targets) {
    if (state.targets.has(entry.definitionIdentity)) {
      const continuation = coverageAdmissionWithOwnedContinuation(
        state,
        entry,
        admission,
        coverageFileHeadScore(entry, admission),
      );
      if (continuation.state.targets.size > state.targets.size)
        return {
          state: continuation.state,
          pendingFileRetained: false,
          pendingFileEligible: pendingFileEligible && !continuation.ownedProgress,
          sourceTurnRetained: continuation.ownedProgress,
        };
      continue;
    }
    const candidate = coverageAdmissionWithCompetingFairTarget(
      state,
      ranked,
      entry,
      targets,
      admission,
      pendingFileEligible,
    );
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function coverageAdmissionWithOwnedOpportunity(
  state: CoverageAdmission,
  fair: RouteTraceCoverageEntry,
  targets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
  ranked: RouteTraceCoverageEntry | undefined,
): CoverageOwnedAdmission {
  const threshold = coverageFileHeadScore(fair, admission);
  const own = coverageAdmissionWithOwnedContinuation(state, fair, admission, threshold, ranked);
  if (own.state.targets.size > state.targets.size) return own;
  const parents =
    ranked === undefined
      ? targets
      : [
          ...targets,
          ...(admission.byPath.get(ranked.atom.scopePath) ?? []).filter((entry) =>
            admission.state.targets.has(entry.definitionIdentity),
          ),
        ];
  for (const parent of parents) {
    if (
      !state.targets.has(parent.definitionIdentity) ||
      coverageFileHeadScore(parent, admission) < threshold
    )
      continue;
    const candidate = coverageAdmissionWithOwnedContinuation(
      state,
      parent,
      admission,
      threshold,
      ranked,
    );
    if (candidate.state.targets.size > state.targets.size) return candidate;
  }
  return { state, ownedProgress: false };
}

function coverageAdmissionWithCompetingFairTarget(
  state: CoverageAdmission,
  ranked: RouteTraceCoverageEntry | undefined,
  fair: RouteTraceCoverageEntry,
  fairTargets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
  pendingFileEligible: boolean,
): CoverageFairAdmission | undefined {
  if (ranked === undefined)
    return coverageFairAdmission(
      coverageAdmissionWithGuardedFairTarget(state, ranked, fair, fairTargets, admission),
    );
  const targets = admission.byPath.get(ranked.atom.scopePath) ?? [];
  const head = targets[0];
  if (head === undefined || !admission.state.targets.has(head.definitionIdentity))
    return coverageFairAdmission(
      coverageAdmissionWithGuardedFairTarget(state, ranked, fair, fairTargets, admission),
    );
  return coverageAdmissionWithTwoPendingFairTargets(
    state,
    ranked,
    fair,
    fairTargets,
    admission,
    pendingFileEligible,
  );
}

function coverageAdmissionWithGuardedFairTarget(
  state: CoverageAdmission,
  ranked: RouteTraceCoverageEntry | undefined,
  fair: RouteTraceCoverageEntry,
  targets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
): CoverageAdmission | undefined {
  const joint = coverageAdmissionWithTarget(state, fair, admission);
  return joint === undefined
    ? undefined
    : coverageAdmissionWithOwnedOpportunity(joint, fair, targets, admission, ranked).state;
}

function coverageAdmissionWithPaidFairCheckpoint(
  joint: CoverageAdmission,
  ranked: RouteTraceCoverageEntry,
  fair: RouteTraceCoverageEntry,
  targets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
  pendingFileEligible: boolean,
): CoverageFairAdmission {
  if (!pendingFileEligible)
    return { state: joint, pendingFileRetained: false, pendingFileEligible: false };
  const threshold = coverageFileHeadScore(fair, admission);
  const owned = coverageAdmissionWithOwnedOpportunity(joint, fair, targets, admission, ranked);
  const tied = coverageAdmissionWithTiedFairPrefix(owned.state, ranked, admission, threshold);
  if (owned.ownedProgress || tied !== owned.state)
    return {
      state: owned.state,
      pendingFileRetained: false,
      pendingFileEligible: false,
      firstFairJoint: joint,
    };
  const second = coverageAdmissionWithPendingFairTarget(tied, ranked, admission, threshold, fair);
  return {
    state: second ?? tied,
    pendingFileRetained: second !== undefined,
    pendingFileEligible: true,
  };
}

function coverageAdmissionWithTiedFairPrefix(
  state: CoverageAdmission,
  ranked: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
  minimumScore: number,
): CoverageAdmission {
  let selected = state;
  const family = ownedCoverageFamily(ranked, admission);
  for (const entry of admission.byPath.get(ranked.atom.scopePath) ?? []) {
    if (
      entry.atom.score !== minimumScore ||
      !family.has(entry.definitionIdentity) ||
      selected.targets.has(entry.definitionIdentity)
    )
      continue;
    selected = coverageAdmissionWithTarget(selected, entry, admission) ?? selected;
  }
  return selected;
}

function ownedCoverageFamily(
  ranked: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
): ReadonlySet<string> {
  const children = admission.ownedChildren.get(ranked.definitionIdentity) ?? [];
  const siblings =
    ranked.parentIdentity === undefined
      ? []
      : (admission.ownedChildren.get(ranked.parentIdentity) ?? []);
  const family = siblings.some((entry) => entry.definitionIdentity === ranked.definitionIdentity)
    ? [...children, ...siblings]
    : children;
  return new Set(family.map((entry) => entry.definitionIdentity));
}

function coverageAdmissionWithTwoPendingFairTargets(
  state: CoverageAdmission,
  ranked: RouteTraceCoverageEntry,
  fair: RouteTraceCoverageEntry,
  fairTargets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
  pendingFileEligible: boolean,
): CoverageFairAdmission | undefined {
  const threshold = coverageFileHeadScore(fair, admission);
  let proposal = copyCoverageAdmission(state);
  let joint = coverageAdmissionWithTarget(proposal, fair, admission);
  let checkpoint = initialFairCheckpoint(
    joint,
    ranked,
    fair,
    fairTargets,
    admission,
    pendingFileEligible,
  );
  proposal = sourceCoverageProposal(checkpoint, proposal);
  for (const entry of admission.byPath.get(ranked.atom.scopePath) ?? []) {
    if (entry.atom.score < threshold) break;
    if (proposal.targets.has(entry.definitionIdentity)) continue;
    if (!admitSharedCoverageTarget(entry, proposal, admission)) continue;
    const source = grownSourceFairCheckpoint(checkpoint, proposal);
    if (source !== undefined) {
      checkpoint = source;
      continue;
    }
    const nextJoint = coverageAdmissionWithTarget(proposal, fair, admission);
    if (nextJoint === undefined) continue;
    joint = nextJoint;
    if (checkpoint?.pendingFileEligible === false) continue;
    const next = coverageAdmissionWithPaidFairCheckpoint(
      nextJoint,
      ranked,
      fair,
      fairTargets,
      admission,
      pendingFileEligible,
    );
    checkpoint = retainedFairCheckpoint(checkpoint, next);
  }
  return completedFairCheckpoint(joint, checkpoint, ranked, fair, fairTargets, admission);
}

function admitSharedCoverageTarget(
  entry: RouteTraceCoverageEntry,
  proposal: CoverageAdmission,
  admission: SharedCoverageAdmission,
): boolean {
  return admitCoverageTarget(
    entry,
    admission.byIdentity,
    proposal,
    admission.totalBytes,
    admission.inputs,
  );
}

function initialFairCheckpoint(
  joint: CoverageAdmission | undefined,
  ranked: RouteTraceCoverageEntry,
  fair: RouteTraceCoverageEntry,
  targets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
  pendingFileEligible: boolean,
): CoverageFairAdmission | undefined {
  return (
    guardedSourceFairCheckpoint(joint, fair, admission) ??
    optionalPaidFairCheckpoint(joint, ranked, fair, targets, admission, pendingFileEligible)
  );
}

function grownSourceFairCheckpoint(
  checkpoint: CoverageFairAdmission | undefined,
  proposal: CoverageAdmission,
): CoverageFairAdmission | undefined {
  return checkpoint?.sourceTurnRetained === true
    ? { ...checkpoint, state: copyCoverageAdmission(proposal) }
    : undefined;
}

function sourceCoverageProposal(
  checkpoint: CoverageFairAdmission | undefined,
  proposal: CoverageAdmission,
): CoverageAdmission {
  return checkpoint?.sourceTurnRetained === true
    ? copyCoverageAdmission(checkpoint.state)
    : proposal;
}

function guardedSourceFairCheckpoint(
  joint: CoverageAdmission | undefined,
  fair: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
): CoverageFairAdmission | undefined {
  if (
    joint === undefined ||
    admission.state.targets.has(fair.definitionIdentity) ||
    (admission.ownedChildren.get(fair.definitionIdentity)?.length ?? 0) === 0
  )
    return undefined;
  const continuation = coverageAdmissionWithOwnedContinuation(
    joint,
    fair,
    admission,
    coverageFileHeadScore(fair, admission),
  );
  return {
    state: continuation.state,
    pendingFileRetained: false,
    pendingFileEligible: true,
    sourceTurnRetained: true,
  };
}

function optionalPaidFairCheckpoint(
  joint: CoverageAdmission | undefined,
  ranked: RouteTraceCoverageEntry,
  fair: RouteTraceCoverageEntry,
  targets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
  pendingFileEligible: boolean,
): CoverageFairAdmission | undefined {
  return joint === undefined
    ? undefined
    : coverageAdmissionWithPaidFairCheckpoint(
        joint,
        ranked,
        fair,
        targets,
        admission,
        pendingFileEligible,
      );
}

function retainedFairCheckpoint(
  previous: CoverageFairAdmission | undefined,
  next: CoverageFairAdmission,
): CoverageFairAdmission {
  return !next.pendingFileEligible || next.pendingFileRetained ? next : (previous ?? next);
}

function completedFairCheckpoint(
  joint: CoverageAdmission | undefined,
  checkpoint: CoverageFairAdmission | undefined,
  ranked: RouteTraceCoverageEntry,
  fair: RouteTraceCoverageEntry,
  targets: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
): CoverageFairAdmission | undefined {
  if (checkpoint?.sourceTurnRetained === true) return checkpoint;
  if (joint === undefined) return undefined;
  if (checkpoint?.pendingFileEligible === false) {
    const selected =
      joint === checkpoint.firstFairJoint
        ? checkpoint.state
        : coverageAdmissionWithOwnedOpportunity(joint, fair, targets, admission, ranked).state;
    return coverageFairAdmission(selected, false, false);
  }
  return checkpoint?.pendingFileRetained === true ? checkpoint : coverageFairAdmission(joint);
}

function coverageFairAdmission(
  state: CoverageAdmission | undefined,
  pendingFileRetained = false,
  pendingFileEligible = true,
): CoverageFairAdmission | undefined {
  return state === undefined ? undefined : { state, pendingFileRetained, pendingFileEligible };
}
function sharedCoverageFairTargets(
  ranked: RouteTraceCoverageEntry | undefined,
  fair: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
): readonly RouteTraceCoverageEntry[] {
  if (ranked === undefined) return fair;
  const fundedPaths = new Set(
    [...admission.byPath].flatMap(([path, targets]) => {
      const head = targets[0];
      return head !== undefined && admission.state.targets.has(head.definitionIdentity)
        ? [path]
        : [];
    }),
  );
  const minimumScore = fair.reduce(
    (score, entry) =>
      fundedPaths.has(entry.atom.scopePath)
        ? score
        : Math.min(score, coverageFileHeadScore(entry, admission)),
    coverageFileHeadScore(ranked, admission),
  );
  const pending = fair
    .filter((entry) =>
      isPendingCoverageFairTarget(entry, ranked, fundedPaths, admission, minimumScore),
    )
    .sort(
      (left, right) =>
        coverageFileHeadScore(right, admission) - coverageFileHeadScore(left, admission) ||
        Number(fundedPaths.has(left.atom.scopePath)) -
          Number(fundedPaths.has(right.atom.scopePath)) ||
        pendingCoverageSourcePriority(right, fundedPaths, admission) -
          pendingCoverageSourcePriority(left, fundedPaths, admission),
    );
  return [
    ...pending.filter((entry) => coverageFileHeadScore(entry, admission) < ranked.atom.score),
    ...pending.filter((entry) => coverageFileHeadScore(entry, admission) >= ranked.atom.score),
  ];
}

function pendingCoverageSourcePriority(
  entry: RouteTraceCoverageEntry,
  fundedPaths: ReadonlySet<string>,
  admission: SharedCoverageAdmission,
): number {
  return Number(
    !fundedPaths.has(entry.atom.scopePath) &&
      canStartOwnedCoverageContinuation(entry, coverageFileHeadScore(entry, admission), admission),
  );
}

function isPendingCoverageFairTarget(
  entry: RouteTraceCoverageEntry,
  ranked: RouteTraceCoverageEntry,
  fundedPaths: ReadonlySet<string>,
  admission: SharedCoverageAdmission,
  minimumScore: number,
): boolean {
  return (
    entry.atom.scopePath !== ranked.atom.scopePath &&
    (!fundedPaths.has(entry.atom.scopePath) ||
      (admission.state.targets.has(entry.definitionIdentity) &&
        hasPendingOwnedCoverageContinuation(entry, admission, minimumScore)))
  );
}

function hasPendingOwnedCoverageContinuation(
  entry: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
  minimumScore: number,
): boolean {
  const threshold = ownedCoverageInitialThreshold(entry, admission, minimumScore);
  const pending = ownedCoverageContinuationChildren(entry, threshold, admission);
  const seen = new Set([entry.definitionIdentity]);
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === undefined || seen.has(next.entry.definitionIdentity)) continue;
    const { entry: child, minimumScore: threshold } = next;
    seen.add(child.definitionIdentity);
    if (!admission.state.targets.has(child.definitionIdentity)) {
      if (canStartOwnedCoverageContinuation(child, threshold, admission)) return true;
      continue;
    }
    const nextThreshold = canStartOwnedCoverageContinuation(child, threshold, admission)
      ? undefined
      : threshold;
    pending.push(...ownedCoverageContinuationChildren(child, nextThreshold, admission));
  }
  return false;
}

function coverageFileHeadScore(
  entry: RouteTraceCoverageEntry,
  admission: SharedCoverageAdmission,
): number {
  return admission.byPath.get(entry.atom.scopePath)?.[0]?.atom.score ?? entry.atom.score;
}

function admitSharedCoveragePrefix(
  ranked: RouteTraceCoverageEntry | undefined,
  fair: readonly RouteTraceCoverageEntry[],
  admission: SharedCoverageAdmission,
): void {
  const prefix = sharedCoveragePrefix(ranked, admission);
  let fairTargets: readonly RouteTraceCoverageEntry[] | undefined;
  let proposal = copyCoverageAdmission(admission.state);
  let joint: CoverageFairAdmission | undefined;
  let pendingJoint: CoverageAdmission | undefined;
  let pendingFileEligible = true;
  let admitted = false;
  for (const entry of prefix) {
    if (proposal.targets.has(entry.definitionIdentity)) continue;
    if (
      !admitCoverageTarget(
        entry,
        admission.byIdentity,
        proposal,
        admission.totalBytes,
        admission.inputs,
      )
    )
      continue;
    admitted = true;
    const source = grownSourceFairCheckpoint(joint, proposal);
    if (source !== undefined) {
      joint = source;
      continue;
    }
    fairTargets ??= sharedCoverageFairTargets(ranked, fair, admission);
    joint =
      coverageAdmissionWithFairTarget(
        proposal,
        fairTargets,
        admission,
        ranked,
        pendingFileEligible,
      ) ?? joint;
    pendingFileEligible = eligiblePendingCoverageTurn(pendingFileEligible, joint);
    pendingJoint = retainedPendingCoverageState(joint, pendingJoint);
    proposal = sourceCoverageProposal(joint, proposal);
  }
  if (!admitted && ranked !== undefined) return;
  if (!admitted) joint = coverageAdmissionWithFairTarget(proposal, fair, admission);
  publishSharedCoverageAdmission(admission.state, proposal, joint, pendingJoint);
}

function eligiblePendingCoverageTurn(
  previous: boolean,
  joint: CoverageFairAdmission | undefined,
): boolean {
  return previous && joint?.pendingFileEligible !== false;
}

function retainedPendingCoverageState(
  joint: CoverageFairAdmission | undefined,
  previous: CoverageAdmission | undefined,
): CoverageAdmission | undefined {
  if (joint?.sourceTurnRetained === true || joint?.pendingFileEligible === false) return undefined;
  return joint?.pendingFileRetained === true ? joint.state : previous;
}

function publishSharedCoverageAdmission(
  state: CoverageAdmission,
  proposal: CoverageAdmission,
  joint: CoverageFairAdmission | undefined,
  pendingJoint: CoverageAdmission | undefined,
): void {
  publishCoverageAdmission(state, pendingJoint ?? joint?.state ?? proposal);
}

function publishCoverageAdmission(state: CoverageAdmission, selected: CoverageAdmission): void {
  state.windows = selected.windows;
  state.bytes = selected.bytes;
  for (const identity of selected.targets) state.targets.add(identity);
}

function admitCoverageTarget(
  entry: RouteTraceCoverageEntry,
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
  state: CoverageAdmission,
  totalBytes: number,
  inputs: ExcerptInputs,
  marginalBytes = totalBytes,
): boolean {
  if (state.targets.has(entry.definitionIdentity)) return true;
  const chain = connectedCoverageChain(entry, byIdentity);
  if (chain.length === 0) return false;
  const candidate = proposedCoverageWindows(chain, state.windows);
  const windows = [...candidate.values()].flat();
  const costs = coverageWindowCosts(windows);
  const bytes = [...costs.values()].reduce((sum, cost) => sum + cost, 0);
  if (bytes > totalBytes || bytes - state.bytes > marginalBytes) return false;
  if (
    windows.some(
      (window) =>
        (coverageWindowCosts([window]).get(window.entry.atom.scopePath) ?? 0) >
        remainingExcerptWindowBytes(window.entry.atom.scopePath, totalBytes, inputs),
    )
  )
    return false;
  state.windows = candidate;
  state.bytes = bytes;
  state.targets.add(entry.definitionIdentity);
  return true;
}

function coverageQueueOpportunities(
  entries: readonly RouteTraceCoverageEntry[],
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
  totalBytes: number,
): ReadonlyMap<string, CoverageQueueOpportunity> {
  const roots = coverageRootTargets(entries, byIdentity);
  const rootGrants = distributeByteBudget(totalBytes, roots.length);
  const opportunities = new Map<string, CoverageQueueOpportunity>();
  for (const [index, root] of roots.entries()) {
    const files = coverageTargetsByPath(root);
    const fileGrants = distributeByteBudget(rootGrants[index] ?? 0, files.length);
    for (const [fileIndex, targets] of files.entries()) {
      const opportunity = { remainingBytes: fileGrants[fileIndex] ?? 0 };
      for (const target of targets) opportunities.set(target.definitionIdentity, opportunity);
    }
  }
  return opportunities;
}

function proposedCoverageWindows(
  chain: readonly RouteTraceCoverageEntry[],
  retained: ReadonlyMap<string, readonly RouteCoverageReadWindow[]>,
): Map<string, readonly RouteCoverageReadWindow[]> {
  const candidate = new Map(retained);
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const entry = chain[index];
    if (entry === undefined) continue;
    const previous = candidate.get(entry.definitionIdentity) ?? [];
    if (previous.some((window) => window.fullBody)) continue;
    const window = coverageBranchWindow(entry, chain[index + 1]);
    if (window === undefined) continue;
    candidate.set(entry.definitionIdentity, window.fullBody ? [window] : [...previous, window]);
  }
  return candidate;
}

function certifiedCoverageParentWitness(
  entry: RouteTraceCoverageEntry,
  child: RouteTraceCoverageEntry | undefined,
): RouteTraceCoverageEntry["parentWitness"] {
  const witness = child?.parentWitness;
  const certified =
    witness?.parentIdentity === entry.definitionIdentity &&
    witness.targetIdentity === child?.definitionIdentity;
  return certified ? witness : undefined;
}

function coverageBranchWindow(
  entry: RouteTraceCoverageEntry,
  child: RouteTraceCoverageEntry | undefined,
): RouteCoverageReadWindow | undefined {
  const compact = certifiedCoverageParentWitness(entry, child);
  const lineRange = compact?.lineRange ?? entry.atom.lineRange;
  if (lineRange === undefined) return undefined;
  return {
    entry,
    lineRange,
    fullBody: compact === undefined,
    observedLines: compact ?? entry.observedLines,
    observedBytes:
      compact === undefined
        ? entry.observedBytes
        : compact.lineBytes.reduce((sum, bytes) => sum + bytes, compact.lineBytes.length - 1),
  };
}

function coverageWindowCosts(
  windows: readonly RouteCoverageReadWindow[],
): ReadonlyMap<string, number> {
  const paths = new Map<string, Map<string, number>>();
  for (const window of windows) {
    const costs = paths.get(window.entry.atom.scopePath) ?? new Map<string, number>();
    const lines = window.observedLines;
    if (lines === undefined) costs.set(window.entry.definitionIdentity, window.observedBytes);
    else
      for (const [index, bytes] of lines.lineBytes.entries()) {
        const line = String(lines.startLine + index);
        costs.set(line, Math.max(costs.get(line) ?? 0, bytes));
        if (index < lines.lineBytes.length - 1) costs.set(`LF:${line}`, 1);
      }
    paths.set(window.entry.atom.scopePath, costs);
  }
  return new Map(
    [...paths].map(([path, costs]) => [
      path,
      [...costs.values()].reduce((sum, bytes) => sum + bytes, 0),
    ]),
  );
}

function coverageRootTargets(
  entries: readonly RouteTraceCoverageEntry[],
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
): readonly (readonly RouteTraceCoverageEntry[])[] {
  const roots = new Map<string, RouteTraceCoverageEntry[]>();
  for (const entry of connectedCoverageOrder(entries)) {
    const root = connectedCoverageChain(entry, byIdentity)[0];
    if (root === undefined) continue;
    const branch = roots.get(root.definitionIdentity) ?? [];
    branch.push(entry);
    roots.set(root.definitionIdentity, branch);
  }
  return [...roots.values()];
}

function relevantCoverageTargets(
  entries: readonly RouteTraceCoverageEntry[],
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
): readonly RouteTraceCoverageEntry[] {
  return interleavedCoverageTargets(
    coverageRootTargets(entries, byIdentity).map((root) =>
      interleavedCoverageTargets(coverageTargetsByPath(root)),
    ),
  );
}

function sharedCoverageTargets(
  entries: readonly RouteTraceCoverageEntry[],
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
): readonly RouteTraceCoverageEntry[] {
  return interleavedCoverageTargets(
    coverageRootTargets(entries, byIdentity).map((root) =>
      [...root].sort((a, b) => b.atom.score - a.atom.score),
    ),
  );
}

function coverageTargetsByPath(
  entries: readonly RouteTraceCoverageEntry[],
): readonly (readonly RouteTraceCoverageEntry[])[] {
  const files = new Map<string, RouteTraceCoverageEntry[]>();
  for (const entry of entries) {
    const queue = files.get(entry.atom.scopePath) ?? [];
    queue.push(entry);
    files.set(entry.atom.scopePath, queue);
  }
  return [...files.values()].map((queue) => {
    queue.sort((a, b) => b.atom.score - a.atom.score);
    return queue;
  });
}

function interleavedCoverageTargets(
  queues: readonly (readonly RouteTraceCoverageEntry[])[],
): readonly RouteTraceCoverageEntry[] {
  const targets: RouteTraceCoverageEntry[] = [];
  for (let index = 0; queues.some((queue) => index < queue.length); index += 1)
    for (const queue of queues) {
      const entry = queue[index];
      if (entry !== undefined) targets.push(entry);
    }
  return targets;
}

function connectedCoverageOrder(
  entries: readonly RouteTraceCoverageEntry[],
): readonly RouteTraceCoverageEntry[] {
  const children = new Map<string, RouteTraceCoverageEntry[]>();
  const roots: RouteTraceCoverageEntry[][] = [];
  for (const entry of entries) {
    if (entry.parentIdentity === undefined) roots.push([entry]);
    else children.set(entry.parentIdentity, [...(children.get(entry.parentIdentity) ?? []), entry]);
  }
  const seen = new Set<string>();
  const ordered: RouteTraceCoverageEntry[] = [];
  while (roots.some((stack) => stack.length > 0)) {
    for (const stack of roots) {
      const entry = stack.pop();
      if (entry === undefined || seen.has(entry.definitionIdentity)) continue;
      seen.add(entry.definitionIdentity);
      ordered.push(entry);
      stack.push(...[...(children.get(entry.definitionIdentity) ?? [])].reverse());
    }
  }
  return ordered;
}

function explicitExcerptPaths(paths: readonly string[], inputs: ExcerptInputs): readonly string[] {
  return paths.filter((path) =>
    (inputs.atomsByPath.get(path) ?? []).some(
      (atom) => atom.provenance.tool === "repo.selectedFile",
    ),
  );
}

function interleavedReadPaths(
  ordinary: readonly string[],
  connected: readonly string[],
): readonly string[] {
  const paths = new Set<string>();
  for (let index = 0; index < Math.max(ordinary.length, connected.length); index += 1) {
    const normal = ordinary[index];
    const traced = connected[index];
    if (normal !== undefined) paths.add(normal);
    if (traced !== undefined) paths.add(traced);
  }
  return [...paths];
}

function connectedCoverageReserves(
  entries: readonly RouteCoverageReadWindow[],
  totalBytes: number,
): ReadonlyMap<string, number> {
  const reserves = new Map<string, number>();
  let remaining = totalBytes;
  for (const [path, bytes] of coverageWindowCosts(entries)) {
    const reserve = Math.min(remaining, bytes);
    if (reserve <= 0) break;
    reserves.set(path, reserve);
    remaining -= reserve;
  }
  return reserves;
}

function routeCoverageReadPlan(
  paths: readonly string[],
  inputs: ExcerptInputs,
): RouteCoverageReadPlan | undefined {
  const allowed = new Set(paths);
  const selected = selectedCoverageEntries(inputs).filter((entry) =>
    allowed.has(entry.atom.scopePath),
  );
  const share = distributeByteBudget(remainingExcerptCapacity(inputs).bytes, 2)[1] ?? 0;
  const entries = fairCoverageEntries(selected, share, inputs);
  const byIdentity = new Map(selected.map((entry) => [entry.definitionIdentity, entry]));
  const eligiblePaths = new Set(
    selected
      .filter((entry) => connectedCoverageChain(entry, byIdentity).length > 0)
      .map((entry) => entry.atom.scopePath),
  );
  if (eligiblePaths.size === 0) return undefined;
  const grouped = new Map<string, RouteCoverageReadWindow[]>();
  for (const entry of entries) {
    const path = entry.entry.atom.scopePath;
    const existing = grouped.get(path) ?? [];
    grouped.set(path, [...existing, entry]);
  }
  const priorities = paths.filter((path) => inputs.priorityPaths?.has(path) === true);
  return {
    ...coverageCycleObservation(inputs, byIdentity, entries),
    paths: [
      ...new Set([
        ...explicitExcerptPaths(paths, inputs),
        ...priorities,
        ...interleavedReadPaths(paths, [...grouped.keys()]),
      ]),
    ],
    entries: grouped,
    eligiblePaths,
    reserves: connectedCoverageReserves(entries, share),
  };
}

function coverageCycleObservation(
  inputs: ExcerptInputs,
  byIdentity: ReadonlyMap<string, RouteTraceCoverageEntry>,
  windows: readonly RouteCoverageReadWindow[],
): Pick<RouteCoverageReadPlan, "requestedStaticCallCycleCount" | "plannedStaticCallCycleCount"> {
  const cycles = requestedCoverageCycles(inputs, byIdentity);
  const whole = new Set(
    windows.filter((window) => window.fullBody).map((window) => window.entry.definitionIdentity),
  );
  return {
    requestedStaticCallCycleCount: cycles.length,
    plannedStaticCallCycleCount: cycles.filter((cycle) => cycle.every((id) => whole.has(id)))
      .length,
  };
}

function currentCoverageEntries(
  path: string,
  inputs: ExcerptInputs,
): readonly RouteCoverageReadWindow[] | undefined {
  const entries = inputs.coveragePlan?.entries.get(path);
  if (
    entries?.every((entry) => inputs.routeCoverage?.isCurrent(entry.entry.atom) === true) !== true
  )
    return undefined;
  return entries;
}

function prioritizedExcerptWindows(
  ordered: readonly LineWindow[],
  explicit: readonly LineWindow[],
): readonly LineWindow[] {
  let windows = [...explicit];
  for (const window of ordered) {
    const covered = [...windows].sort((a, b) => a.startLine - b.startLine);
    windows = [...windows, ...uncoveredExcerptSegments(window, covered, 0)];
  }
  return windows;
}

function atomicCoverageWindows(
  ordinary: readonly LineWindow[],
  connected: readonly LineWindow[],
  atoms: readonly EvidenceAtom[],
): readonly LineWindow[] {
  const boundaries = connected.flatMap((range) => [range.startLine, range.endLine + 1]);
  const segments = ordinary.flatMap((window) => {
    const starts = [
      ...new Set([
        window.startLine,
        ...boundaries.filter((line) => line > window.startLine && line <= window.endLine),
        window.endLine + 1,
      ]),
    ].sort((a, b) => a - b);
    return starts.slice(0, -1).map((startLine, index) => ({
      startLine,
      endLine: (starts[index + 1] ?? window.endLine + 1) - 1,
    }));
  });
  return rankedExcerptWindows(segments, atoms);
}

function independentOrdinaryWindows(atoms: readonly EvidenceAtom[]): readonly LineWindow[] {
  const ordinary = atoms.filter((atom) => atom.provenance.tool !== "discovered-symbol-definition");
  return ordinary.length === 0 ? [] : excerptLineWindows(ordinary).windows;
}

function overlappingLineWindows(left: LineWindow, right: LineWindow): boolean {
  return left.startLine <= right.endLine && right.startLine <= left.endLine;
}

function scheduledCoverageWindows(
  selection: ExcerptWindowSelection,
  atoms: readonly EvidenceAtom[],
  ranges: readonly LineWindow[],
): ExcerptWindowSelection {
  const explicit = atoms.filter((atom) => atom.provenance.tool === "repo.selectedFile");
  const funded = prioritizedExcerptWindows(
    ranges,
    explicit.length === 0 ? [] : excerptLineWindows(explicit).windows,
  );
  const ordinary = prioritizedExcerptWindows(independentOrdinaryWindows(atoms), funded).slice(
    funded.length,
  );
  const protectedWindows = [...funded, ...ordinary];
  const definitions = atoms.filter(
    (atom) =>
      atom.provenance.tool === "discovered-symbol-definition" && atom.lineRange !== undefined,
  );
  const definitionWindows = prioritizedExcerptWindows(
    atomicCoverageWindows(selection.windows, ranges, atoms),
    funded,
  )
    .slice(funded.length)
    .filter((window) =>
      definitions.some(
        (atom) => atom.lineRange !== undefined && overlappingLineWindows(window, atom.lineRange),
      ),
    );
  const deferred = prioritizedExcerptWindows(
    atomicCoverageWindows(selection.windows, ranges, atoms),
    protectedWindows,
  ).slice(protectedWindows.length);
  return {
    ...selection,
    coverageApplied: true,
    ordinaryWindows: ordinary,
    fundedWindows: funded,
    definitionWindows,
    deferredDefinitionRangeCount: definitionWindows.length,
    windows: [...protectedWindows, ...deferred],
  };
}

function coverageExcerptLineWindows(path: string, inputs: ExcerptInputs): ExcerptWindowSelection {
  const atoms = inputs.atomsByPath.get(path) ?? [];
  const selection = excerptLineWindows(atoms);
  const entries = currentCoverageEntries(path, inputs);
  if (entries === undefined) {
    return ordinaryExcerptLineWindows(selection, atoms);
  }
  return scheduledCoverageWindows(
    selection,
    atoms,
    entries.map((entry) => entry.lineRange),
  );
}

function ordinaryExcerptLineWindows(
  selection: ExcerptWindowSelection,
  atoms: readonly EvidenceAtom[],
): ExcerptWindowSelection {
  const ordinary = atoms.filter((atom) => atom.provenance.tool !== "discovered-symbol-definition");
  if (ordinary.length === 0) return selection;
  const anchors = atoms.filter(
    (atom) =>
      atom.provenance.tool === "discovered-symbol-definition" &&
      atom.lineRange !== undefined &&
      (atom.edge === undefined ||
        ordinary.some(
          (candidate) =>
            candidate.lineRange !== undefined &&
            overlappingLineWindows(lineWindowForAtom(atom), candidate.lineRange),
        )),
  );
  const explicit = ordinary.filter(
    (atom) => atom.provenance.tool === "repo.selectedFile" && atom.lineRange !== undefined,
  );
  const prefix = prioritizedExcerptWindows(
    anchors.length === 0 ? [] : excerptLineWindows(anchors).windows,
    explicit.length === 0 ? [] : excerptLineWindows(explicit).windows,
  );
  return {
    ...selection,
    windows: prioritizedExcerptWindows(
      [...excerptLineWindows(ordinary).windows, ...selection.windows],
      prefix,
    ),
  };
}

function staleCoverageRead(
  path: string,
  inputs: ExcerptInputs,
  selection: ExcerptWindowSelection,
  result: ReadExcerptResult,
): ReadPathExcerptWindowsResult | undefined {
  if (selection.coverageApplied !== true || currentCoverageEntries(path, inputs) !== undefined)
    return undefined;
  const bytesConsumed =
    result.windows === undefined
      ? Buffer.byteLength(result.content)
      : result.windows.reduce((bytes, window) => bytes + Buffer.byteLength(window.content), 0);
  return { ...unreadExcerptWindows(selection, false), bytesConsumed, invalidatesPrevious: true };
}

function excerptLineWindows(
  atomsForPath: readonly EvidenceAtom[] | undefined,
): ExcerptWindowSelection {
  if (atomsForPath === undefined || atomsForPath.length === 0) {
    return { windows: [DEFAULT_EXCERPT_WINDOW], omittedWindowCount: 0 };
  }
  const merged = mergeWindowsByTracePriority(atomsForPath);
  const selected = rankedExcerptWindows(merged, atomsForPath);
  return {
    windows: selected,
    omittedWindowCount: Math.max(0, merged.length - selected.length),
  };
}

function exhaustedDimensions(remainingFiles: number, remainingBytes: number): string {
  return [
    ...(remainingFiles <= 0 ? ["filesRead"] : []),
    ...(remainingBytes <= 0 ? ["excerptBytes"] : []),
  ].join(", ");
}

interface ReadPathExcerptWindowsResult {
  readonly queryFacetObservation?: ReadExcerptResult["queryFacetObservation"];
  readonly anchoredWindowCount: number;
  readonly windows: readonly ExcerptWindow[];
  readonly bytesConsumed: number;
  readonly omittedWindowCount: number;
  readonly truncatedWindowCount: number;
  readonly deadlineReached: boolean;
  readonly ordinaryRangeCount?: number | undefined;
  readonly ordinaryServedRangeCount?: number | undefined;
  readonly deferredDefinitionRangeCount?: number | undefined;
  readonly processedRanges?: readonly LineWindow[] | undefined;
  readonly completedRanges?: readonly LineWindow[] | undefined;
  readonly sourceFingerprint?: string | undefined;
  readonly ordinaryWindows?: readonly LineWindow[] | undefined;
  readonly invalidatesPrevious?: boolean | undefined;
  readonly coverageApplied?: boolean | undefined;
  readonly unavailableRangeCount?: number | undefined;
}

type ExcerptSkippedReason = "too-large" | "unsupported" | "timeout";

interface ReadPathExcerptTaskResult {
  readonly scopePath: string;
  readonly result?: ReadPathExcerptWindowsResult | undefined;
  readonly skippedReason?: ExcerptSkippedReason | undefined;
  readonly omissionReason?: CandidateOmissionReason | undefined;
}

function appendReadExcerptWindows(
  result: ReadExcerptResult,
  windows: ExcerptWindow[],
  preserveWindowIdentity = false,
): { readonly bytes: number; readonly truncated: number; readonly anchored: number } {
  let bytes = 0;
  let truncated = 0;
  let anchored = 0;
  const seen = new Set(windows.map(excerptWindowKey));
  for (const read of result.windows ?? [result]) {
    const range = read.atom.lineRange;
    if (range === undefined) continue;
    const identity =
      read.truncated || preserveWindowIdentity
        ? connectedContextActivityDigest("keiko.excerpt-window.v1", [
            String(range.startLine),
            String(range.endLine),
            read.content,
          ])
        : undefined;
    const key = excerptWindowKey({ ...range, content: "", identity });
    if (seen.has(key)) continue;
    seen.add(key);
    windows.push({
      ...range,
      content: read.content,
      ...(identity === undefined ? {} : { identity }),
    });
    bytes += utf8ByteLength(read.content);
    truncated += Number(read.truncated);
    anchored += Number(read.anchoredWindowApplied === true);
  }
  return { bytes, truncated, anchored };
}

function excerptWindowKey(window: ExcerptWindow): string {
  return JSON.stringify([window.startLine, window.endLine, window.identity ?? null]);
}

function remainingExcerptWindowBytes(
  scopePath: string,
  availableBytes: number,
  inputs: ExcerptInputs,
): number {
  return Math.min(
    inputs.knownFitFileBytes?.get(scopePath) ?? MAX_EXCERPT_WINDOW_BYTES,
    availableBytes,
  );
}

function qualifiedWholeFileRanges(
  scopePath: string,
  windows: readonly LineWindow[],
  inputs: ExcerptInputs,
): boolean {
  if (inputs.knownFitFileBytes?.has(scopePath) !== true) return false;
  const wholeFile = (inputs.atomsByPath.get(scopePath) ?? []).find(
    (atom) =>
      atom.provenance.kind === "file-listing" &&
      atom.provenance.tool === "repo.findFiles" &&
      atom.lineRange !== undefined,
  );
  return (
    wholeFile !== undefined && windows.every((window) => windowContainsAtom(window, wholeFile))
  );
}

function hasExplicitExcerptSelection(scopePath: string, inputs: ExcerptInputs): boolean {
  return (inputs.atomsByPath.get(scopePath) ?? []).some(
    (atom) => atom.provenance.tool === "repo.selectedFile",
  );
}

function previousExcerptCoverageInvalidated(
  scopePath: string,
  inputs: ExcerptInputs,
  selection: ExcerptWindowSelection,
): boolean {
  return (
    inputs.previousExcerptResults?.get(scopePath)?.coverageApplied === true &&
    selection.coverageApplied !== true
  );
}

async function readPathExcerptWindows(
  scopePath: string,
  inputs: ExcerptInputs,
  remainingBytes: number,
): Promise<ReadPathExcerptWindowsResult> {
  const selection = coverageExcerptLineWindows(scopePath, inputs);
  if (previousExcerptCoverageInvalidated(scopePath, inputs, selection))
    return { ...unreadExcerptWindows(selection, false), invalidatesPrevious: true };
  throwIfCancelled(inputs.signal);
  if (inputs.nowMs() >= inputs.deadlineAtMs || remainingBytes <= 0)
    return unreadExcerptWindows(selection, inputs.nowMs() >= inputs.deadlineAtMs);
  const completed = completedPathExcerptRead(scopePath, inputs, selection);
  if (completed !== undefined) return completed;
  const result = await readExplicitExcerpt(
    inputs.searchScope,
    pathExcerptRequest(scopePath, inputs, remainingBytes, selection),
    {
      fs: inputs.fs,
      nowMs: inputs.nowMs,
      deadlineAtMs: inputs.deadlineAtMs,
      ...(inputs.signal === undefined ? {} : { signal: inputs.signal }),
    },
    hasExplicitExcerptSelection(scopePath, inputs),
  );
  throwIfCancelled(inputs.signal);
  if (inputs.nowMs() >= inputs.deadlineAtMs)
    return {
      ...unreadExcerptWindows(selection, true),
      bytesConsumed: returnedExcerptBytes(result),
      invalidatesPrevious: true,
    };
  const stale = staleCoverageRead(scopePath, inputs, selection, result);
  if (stale !== undefined) return stale;
  return readPathExcerptResult(scopePath, inputs, selection, result);
}

function pathExcerptRequest(
  scopePath: string,
  inputs: ExcerptInputs,
  remainingBytes: number,
  selection: ExcerptWindowSelection,
): ReadExcerptRequest {
  const previous = inputs.previousExcerptResults?.get(scopePath);
  return {
    scopePath,
    query: ordinaryExcerptFacetQuery(scopePath, inputs, selection),
    ...containingExcerptRange(selection.windows),
    ranges: selection.fundedWindows ?? [],
    rangeQueues:
      selection.coverageApplied === true
        ? [selection.ordinaryWindows ?? [], selection.definitionWindows ?? []]
        : [selection.windows],
    firstRoundOnly: inputs.firstExcerptRound === true,
    processedRanges: previous?.processedRanges,
    completedRanges: previous?.completedRanges,
    expectedSourceFingerprint: previous?.sourceFingerprint,
    maxBytes: remainingExcerptWindowBytes(scopePath, remainingBytes, inputs),
    preferCompleteDocument: preferCompleteDocumentExcerpt(scopePath, inputs, selection),
    anchors: qualifiedWholeFileRanges(scopePath, selection.windows, inputs)
      ? undefined
      : inputs.anchors,
    maxTotalBytes: remainingBytes,
    maxWindows: Math.max(1, remainingBytes),
  };
}

function ordinaryExcerptFacetQuery(
  scopePath: string,
  inputs: ExcerptInputs,
  selection: ExcerptWindowSelection,
): RetrievalQuery | undefined {
  if (
    inputs.query?.kind !== "natural-language" ||
    selection.coverageApplied === true ||
    (inputs.atomsByPath.get(scopePath) ?? []).some(
      (atom) =>
        (atom.provenance.tool === "repo.selectedFile" && atom.lineRange !== undefined) ||
        (atom.provenance.kind === "structural" &&
          atom.provenance.tool === "endpoint-contract-server-route") ||
        (atom.provenance.tool !== "repo.selectedFile" && tracePriority(atom) > 0),
    )
  )
    return undefined;
  return inputs.query;
}

function preferCompleteDocumentExcerpt(
  scopePath: string,
  inputs: ExcerptInputs,
  selection: ExcerptWindowSelection,
): boolean {
  if (
    inputs.query?.kind !== "natural-language" ||
    selection.coverageApplied === true ||
    hasExplicitExcerptSelection(scopePath, inputs)
  )
    return false;
  const bucket = candidateBucketForPath(scopePath);
  return bucket === "docs" || bucket === "overview-doc" || bucket === "canonical-metadata";
}

function readPathExcerptResult(
  scopePath: string,
  inputs: ExcerptInputs,
  selection: ExcerptWindowSelection,
  result: ReadExcerptResult,
): ReadPathExcerptWindowsResult {
  const windows: ExcerptWindow[] = [];
  const appended = appendReadExcerptWindows(result, windows, true);
  return {
    windows,
    queryFacetObservation: result.queryFacetObservation,
    processedRanges: result.processedRanges,
    completedRanges: result.completedRanges,
    sourceFingerprint: result.sourceFingerprint,
    unavailableRangeCount: result.unavailableRangeCount,
    coverageApplied: selection.coverageApplied === true,
    ordinaryWindows: selection.ordinaryWindows,
    ...excerptQueueObservation(selection, windows),
    bytesConsumed: appended.bytes,
    truncatedWindowCount: appended.truncated,
    anchoredWindowCount: Math.max(
      appended.anchored,
      explicitLineAnchoredWindowCount(windows, inputs.atomsByPath.get(scopePath)),
    ),
    deadlineReached: false,
    omittedWindowCount: selection.omittedWindowCount + (result.omittedRangeCount ?? 0),
  };
}

function completedPathExcerptRead(
  path: string,
  inputs: ExcerptInputs,
  selection: ExcerptWindowSelection,
): ReadPathExcerptWindowsResult | undefined {
  const previous = inputs.previousExcerptResults?.get(path);
  if (previous === undefined) return undefined;
  const processed = new Set((previous.processedRanges ?? []).map((range) => JSON.stringify(range)));
  const ranges =
    selection.coverageApplied === true
      ? [
          ...(selection.fundedWindows ?? []),
          ...(selection.ordinaryWindows ?? []),
          ...(selection.definitionWindows ?? []),
        ]
      : selection.windows;
  if (!ranges.every((range) => processed.has(JSON.stringify(range)))) return undefined;
  return {
    ...unreadExcerptWindows(selection, false),
    omittedWindowCount: selection.omittedWindowCount,
    completedRanges: previous.completedRanges,
    sourceFingerprint: previous.sourceFingerprint,
    coverageApplied: selection.coverageApplied === true,
    ordinaryWindows: selection.ordinaryWindows,
  };
}

function returnedExcerptBytes(result: ReadExcerptResult): number {
  return (result.windows ?? [result]).reduce(
    (bytes, view) => bytes + utf8ByteLength(view.content),
    0,
  );
}

async function readExplicitExcerpt(
  scope: SearchScope,
  request: ReadExcerptRequest,
  deps: Parameters<typeof readExcerpt>[2],
  hasExplicitSelection: boolean,
): Promise<ReadExcerptResult> {
  try {
    return await readExcerpt(scope, request, deps);
  } catch (error) {
    if (
      !hasExplicitSelection ||
      !(error instanceof RepoSearchUnsupportedFileError) ||
      error.reason !== "outside-range"
    )
      throw error;
    return readExcerpt(
      scope,
      {
        ...request,
        ...DEFAULT_EXCERPT_WINDOW,
        ranges: [DEFAULT_EXCERPT_WINDOW],
        rangeQueues: request.rangeQueues === undefined ? undefined : [[]],
        firstRoundOnly: undefined,
      },
      deps,
    );
  }
}

function explicitLineAnchoredWindowCount(
  windows: readonly ExcerptWindow[],
  atoms: readonly EvidenceAtom[] | undefined,
): number {
  const lines = (atoms ?? [])
    .filter((atom) => atom.provenance.tool === "repo.selectedFile" && atom.lineRange !== undefined)
    .flatMap((atom) => (atom.lineRange === undefined ? [] : [atom.lineRange.startLine]));
  return windows.filter((window) =>
    lines.some((line) => line >= window.startLine && line <= window.endLine),
  ).length;
}

function containingExcerptRange(windows: readonly LineWindow[]): LineWindow {
  let startLine = Infinity;
  let endLine = 1;
  for (const window of windows) {
    startLine = Math.min(startLine, window.startLine);
    endLine = Math.max(endLine, window.endLine);
  }
  return { startLine, endLine };
}

function unreadExcerptWindows(
  selection: ExcerptWindowSelection,
  deadlineReached: boolean,
): ReadPathExcerptWindowsResult {
  return {
    windows: [],
    ...excerptQueueObservation(selection, []),
    bytesConsumed: 0,
    truncatedWindowCount: 0,
    anchoredWindowCount: 0,
    omittedWindowCount: selection.omittedWindowCount + selection.windows.length,
    deadlineReached,
  };
}

function excerptQueueObservation(
  selection: ExcerptWindowSelection,
  windows: readonly ExcerptWindow[],
): Pick<
  ExcerptReadObservation,
  "ordinaryRangeCount" | "ordinaryServedRangeCount" | "deferredDefinitionRangeCount"
> {
  if (selection.ordinaryWindows === undefined) return {};
  return {
    ordinaryRangeCount: selection.ordinaryWindows.length,
    ordinaryServedRangeCount: selection.ordinaryWindows.filter((requested) =>
      windows.some(
        (returned) => returned.content.length > 0 && overlappingLineWindows(requested, returned),
      ),
    ).length,
    deferredDefinitionRangeCount: selection.deferredDefinitionRangeCount ?? 0,
  };
}

function excerptReadLossSummary(state: ExcerptWaveState, nowMs: () => number): UncertaintyMarker[] {
  if (
    state.omittedWindowCount === 0 &&
    state.truncatedWindowCount === 0 &&
    state.omitted.length === 0
  )
    return [];
  return [
    {
      kind: "scope-incomplete",
      claim:
        `excerpt read limits omitted ${String(state.omittedWindowCount)} additional matching range(s); ` +
        `excerpt byte limit truncated ${String(state.truncatedWindowCount)} selected range(s); ` +
        `${String(state.omitted.length)} files unavailable during excerpt reading`,
      impactedAtomIds: [],
      emittedAtMs: nowMs(),
    },
  ];
}

function excerptOmissionReason(reason: string): CandidateOmissionReason {
  if (reason === "binary") return "binary";
  if (reason === "timeout" || reason === "aborted") return "budget-exhausted";
  if (reason === "denied" || reason === "outside-scope") return "outside-scope";
  if (reason === "ignored") return "ignored";
  return "tool-unavailable";
}

function distributeByteBudget(totalBytes: number, slots: number): readonly number[] {
  if (slots <= 0 || totalBytes <= 0) return [];
  const base = Math.floor(totalBytes / slots);
  const remainder = totalBytes % slots;
  return Array.from({ length: slots }, (_value, index) => base + (index < remainder ? 1 : 0));
}

async function readPathExcerptTask(
  scopePath: string,
  inputs: ExcerptInputs,
  byteBudget: number,
): Promise<ReadPathExcerptTaskResult> {
  try {
    return {
      scopePath,
      result: await readPathExcerptWindows(scopePath, inputs, byteBudget),
    };
  } catch (error) {
    // A single unreadable file (unsupported/binary, or larger than the excerpt read cap) must
    // degrade to a skipped excerpt, never crash the whole grounded answer. Other kept files and
    // the rest of the pipeline continue; the file simply contributes no excerpt content.
    if (error instanceof FileTooLargeError) {
      return {
        scopePath,
        skippedReason: "too-large",
        omissionReason: "size-exceeded",
        result:
          inputs.previousExcerptResults?.has(scopePath) === true
            ? {
                ...unreadExcerptWindows(coverageExcerptLineWindows(scopePath, inputs), false),
                invalidatesPrevious: true,
              }
            : undefined,
      };
    }
    if (error instanceof RepoSearchUnsupportedFileError) {
      // Preserve the stop reason (#3347 P1): the excerpt facade reports an elapsed-budget stop as
      // `timeout`, and flattening that to `unsupported` erased the only evidence that this file was
      // dropped because the request ran out of time — so no elapsed-budget marker was raised and
      // the completion status reported an unblocked elapsed budget.
      return {
        scopePath,
        result:
          inputs.previousExcerptResults?.has(scopePath) === true
            ? {
                ...unreadExcerptWindows(
                  coverageExcerptLineWindows(scopePath, inputs),
                  error.reason === "timeout",
                ),
                invalidatesPrevious: true,
              }
            : undefined,
        skippedReason: error.reason === "timeout" ? "timeout" : "unsupported",
        omissionReason: excerptOmissionReason(error.reason),
      };
    }
    throw error;
  }
}

interface RemainingExcerptCapacity {
  readonly files: number;
  readonly bytes: number;
}

function remainingExcerptCapacity(inputs: ExcerptInputs): RemainingExcerptCapacity {
  return {
    files: Math.max(
      0,
      (inputs.budget.filesReadMax ?? Number.POSITIVE_INFINITY) - inputs.initialUsage.filesRead,
    ),
    bytes: Math.max(0, inputs.budget.excerptBytesMax - inputs.initialUsage.excerptBytes),
  };
}

// Both ways the absolute deadline can stop one file's excerpt read: the loop observed it after a
// read returned (and dropped that result), or the excerpt facade stopped the read itself and
// reported `timeout`.
function excerptTaskStoppedByDeadline({
  result,
  skippedReason,
}: ReadPathExcerptTaskResult): boolean {
  return result?.deadlineReached === true || skippedReason === "timeout";
}

function stoppedExcerptReads(
  inputs: ExcerptInputs,
  remainingFiles: number,
  remainingBytes: number,
): ExcerptReadSummary | undefined {
  if (inputs.nowMs() >= inputs.deadlineAtMs) {
    return {
      excerpts: new Map(),
      uncertainty: [budgetClipped("budget-exhausted on elapsedMs", inputs.nowMs())],
      elapsedBudgetBlocked: true,
    };
  }
  if (remainingFiles <= 0 || remainingBytes <= 0) {
    const dimensions = exhaustedDimensions(remainingFiles, remainingBytes);
    return {
      excerpts: new Map(),
      uncertainty: [budgetClipped(`budget-exhausted on ${dimensions}`, inputs.nowMs())],
      elapsedBudgetBlocked: false,
    };
  }
  return undefined;
}

async function readKeptExcerpts(
  keptPaths: readonly string[],
  inputs: ExcerptInputs,
): Promise<ExcerptReadSummary> {
  throwIfCancelled(inputs.signal);
  const excerpts = new Map<string, readonly ExcerptWindow[]>();
  const uncertainty: UncertaintyMarker[] = [];
  const { files: remainingFiles, bytes: remainingBytes } = remainingExcerptCapacity(inputs);
  const stopped = stoppedExcerptReads(inputs, remainingFiles, remainingBytes);
  if (stopped !== undefined)
    return {
      ...stopped,
      omitted: budgetExcerptOmissions(keptPaths, inputs.nowMs()),
      observation: excerptReadObservation(
        keptPaths.length,
        0,
        0,
        remainingFiles <= 0,
        remainingBytes <= 0,
        stopped.elapsedBudgetBlocked,
      ),
    };
  const coveragePlan = routeCoverageReadPlan(keptPaths, inputs);
  const readablePaths = (coveragePlan?.paths ?? keptPaths).slice(0, remainingFiles);
  const readInputs = { ...inputs, coveragePlan };
  if (readablePaths.length < keptPaths.length) {
    uncertainty.push(budgetClipped("budget-exhausted on filesRead", inputs.nowMs()));
  }
  const state = initialExcerptWaveState(
    excerpts,
    uncertainty,
    remainingBytes,
    readInputs,
    readablePaths,
  );
  await readPreparedExcerptWaves(readablePaths, readInputs, state);
  uncertainty.push(...excerptReadLossSummary(state, inputs.nowMs));
  if (state.elapsedBudgetBlocked) {
    uncertainty.push(budgetClipped("budget-exhausted on elapsedMs", inputs.nowMs()));
  }
  return withCycleReadObservation(
    completedExcerptSummary(keptPaths, readablePaths, state, inputs.nowMs),
    coveragePlan,
  );
}

function withCycleReadObservation(
  summary: ExcerptReadSummary,
  plan: RouteCoverageReadPlan | undefined,
): ExcerptReadSummary {
  if (plan === undefined || summary.observation === undefined) return summary;
  return {
    ...summary,
    observation: {
      ...summary.observation,
      requestedStaticCallCycleCount: plan.requestedStaticCallCycleCount,
      plannedStaticCallCycleCount: plan.plannedStaticCallCycleCount,
    },
  };
}

async function readPreparedExcerptWaves(
  paths: readonly string[],
  inputs: ExcerptInputs,
  state: ExcerptWaveState,
): Promise<void> {
  if (!requiresBoundedExcerptOpportunities(inputs)) {
    await readExcerptWaves(paths, inputs, state);
    return;
  }
  reserveInitialExcerptOpportunities(paths, inputs, state);
  await readExcerptWaves(paths, { ...inputs, firstExcerptRound: true }, state);
  state.coverageReserves.clear();
  await readExcerptExpansionWaves(paths, inputs, state);
}

function requiresBoundedExcerptOpportunities(inputs: ExcerptInputs): boolean {
  if (inputs.coveragePlan !== undefined) return true;
  return [...inputs.atomsByPath.values()].some((atoms) =>
    atoms.some((atom) => tracePriority(atom) > 0 && atom.provenance.tool !== "repo.selectedFile"),
  );
}

async function readExcerptExpansionWaves(
  paths: readonly string[],
  inputs: ExcerptInputs,
  state: ExcerptWaveState,
): Promise<void> {
  const unavailablePaths = new Set(state.omitted.map((entry) => entry.scopePath));
  const retryablePaths = paths.filter((path) => !unavailablePaths.has(path));
  const servedPaths = new Set(
    retryablePaths.filter((path) =>
      state.excerpts.get(path)?.some((view) => view.content.length > 0),
    ),
  );
  const expansionInputs = { ...inputs, previousExcerptResults: state.pathResults };
  const budgetBlocked = (): boolean => state.elapsedBudgetBlocked || state.remainingBytes <= 0;
  if (budgetBlocked()) return;
  await readExcerptWaves(
    retryablePaths.filter((path) => !servedPaths.has(path)),
    expansionInputs,
    state,
  );
  if (budgetBlocked()) return;
  await readExcerptWaves(
    retryablePaths.filter((path) => servedPaths.has(path)),
    expansionInputs,
    state,
  );
}

function initialExcerptWaveState(
  excerpts: Map<string, readonly ExcerptWindow[]>,
  uncertainty: UncertaintyMarker[],
  remainingBytes: number,
  inputs: ExcerptInputs,
  readablePaths: readonly string[],
): ExcerptWaveState {
  return {
    excerpts,
    uncertainty,
    remainingBytes,
    bytesConsumed: 0,
    readPaths: new Set(),
    anchoredWindowCount: 0,
    elapsedBudgetBlocked: false,
    byteBudgetOmittedPaths: undefined,
    omitted: [],
    omittedWindowCount: 0,
    truncatedWindowCount: 0,
    pathResults: new Map(),
    coverageReserves: new Map(
      [...(inputs.coveragePlan?.reserves ?? [])].filter(([path]) => readablePaths.includes(path)),
    ),
  };
}

function excerptReadObservation(
  unreadFileCount: number,
  omittedRangeCount: number,
  truncatedWindowCount: number,
  fileGrantBlocked: boolean,
  byteGrantBlocked: boolean,
  deadlineBlocked: boolean,
): ExcerptReadObservation {
  const stopReasons: ExcerptStopReason[] = [];
  if (fileGrantBlocked) stopReasons.push("file-grant");
  if (byteGrantBlocked) stopReasons.push("byte-grant");
  if (deadlineBlocked) stopReasons.push("deadline");
  return {
    unreadFileCount,
    omittedRangeCount,
    truncatedWindowCount,
    stopReasons,
    readBudgetBlocked: fileGrantBlocked || byteGrantBlocked,
  };
}

function budgetExcerptOmissions(paths: readonly string[], nowMs: number): OmittedContextEntry[] {
  return paths.map((scopePath) => ({ scopePath, reason: "budget-exhausted", omittedAtMs: nowMs }));
}

function completedExcerptSummary(
  keptPaths: readonly string[],
  readablePaths: readonly string[],
  state: ExcerptWaveState,
  nowMs: () => number,
): ExcerptReadSummary {
  const accounted = new Set([
    ...state.excerpts.keys(),
    ...state.omitted.map((entry) => entry.scopePath),
  ]);
  const readable = new Set(readablePaths);
  const stoppedPaths = keptPaths.filter(
    (path) => !accounted.has(path) && (state.elapsedBudgetBlocked || !readable.has(path)),
  );
  return {
    excerpts: state.excerpts,
    bytesConsumed: state.bytesConsumed,
    filesRead: state.readPaths.size,
    uncertainty: state.uncertainty,
    observation: {
      ...excerptReadObservation(
        keptPaths.length - state.excerpts.size,
        state.omittedWindowCount,
        state.truncatedWindowCount,
        readablePaths.length < keptPaths.length,
        (state.byteBudgetOmittedPaths?.length ?? 0) > 0 ||
          (state.remainingBytes <= 0 &&
            (state.omittedWindowCount > 0 || state.truncatedWindowCount > 0)),
        state.elapsedBudgetBlocked,
      ),
      ...excerptQueueObservationSummary(state),
      ...queryFacetObservationSummary(state.pathResults),
    },
    omitted: [
      ...state.omitted,
      ...(stoppedPaths.length === 0 ? [] : budgetExcerptOmissions(stoppedPaths, nowMs())),
    ],
    elapsedBudgetBlocked: state.elapsedBudgetBlocked,
    readWindowCount: [...state.excerpts.values()].reduce(
      (count, windows) => count + windows.length,
      0,
    ),
    anchoredWindowCount: state.anchoredWindowCount,
    ...(state.byteBudgetOmittedPaths === undefined
      ? {}
      : { byteBudgetOmittedPaths: state.byteBudgetOmittedPaths }),
  };
}

interface ExcerptWaveState {
  readonly pathResults: Map<string, ReadPathExcerptWindowsResult>;
  readonly coverageReserves: Map<string, number>;
  readonly omitted: OmittedContextEntry[];
  omittedWindowCount: number;
  truncatedWindowCount: number;
  readonly excerpts: Map<string, readonly ExcerptWindow[]>;
  readonly uncertainty: UncertaintyMarker[];
  remainingBytes: number;
  bytesConsumed: number;
  readonly readPaths: Set<string>;
  anchoredWindowCount: number;
  elapsedBudgetBlocked: boolean;
  byteBudgetOmittedPaths: readonly string[] | undefined;
  ordinaryRangeCount?: number | undefined;
  ordinaryServedRangeCount?: number | undefined;
  deferredDefinitionRangeCount?: number | undefined;
}

function excerptQueueObservationSummary(
  state: ExcerptWaveState,
): Pick<
  ExcerptReadObservation,
  "ordinaryRangeCount" | "ordinaryServedRangeCount" | "deferredDefinitionRangeCount"
> {
  if (state.ordinaryRangeCount === undefined) return {};
  return {
    ordinaryRangeCount: state.ordinaryRangeCount,
    ordinaryServedRangeCount: state.ordinaryServedRangeCount ?? 0,
    deferredDefinitionRangeCount: state.deferredDefinitionRangeCount ?? 0,
  };
}

function queryFacetObservationSummary(
  paths: ReadonlyMap<string, ReadPathExcerptWindowsResult>,
): Pick<ExcerptReadObservation, "plannedQueryFacetCount" | "servedQueryFacetCount"> {
  const observations = [...paths.values()].flatMap((result) =>
    result.queryFacetObservation === undefined ? [] : [result.queryFacetObservation],
  );
  if (observations.length === 0) return {};
  return {
    plannedQueryFacetCount: observations.reduce(
      (sum, observed) => sum + observed.plannedGroups.length,
      0,
    ),
    servedQueryFacetCount: observations.reduce(
      (sum, observed) => sum + observed.servedGroups.length,
      0,
    ),
  };
}

function appendExcerptQueueObservation(
  result: ReadPathExcerptWindowsResult | undefined,
  state: ExcerptWaveState,
): void {
  if (result?.ordinaryRangeCount === undefined) return;
  state.ordinaryRangeCount = (state.ordinaryRangeCount ?? 0) + result.ordinaryRangeCount;
  state.ordinaryServedRangeCount =
    (state.ordinaryServedRangeCount ?? 0) + (result.ordinaryServedRangeCount ?? 0);
  state.deferredDefinitionRangeCount =
    (state.deferredDefinitionRangeCount ?? 0) + (result.deferredDefinitionRangeCount ?? 0);
}

function appendExcerptWave(
  results: readonly ReadPathExcerptTaskResult[],
  inputs: ExcerptInputs,
  state: ExcerptWaveState,
): void {
  for (const task of results) {
    throwIfCancelled(inputs.signal);
    appendExcerptTask(task, inputs, state);
  }
}

function appendExcerptTask(
  task: ReadPathExcerptTaskResult,
  inputs: ExcerptInputs,
  state: ExcerptWaveState,
): void {
  const { scopePath, result } = task;
  const previous = state.pathResults.get(scopePath);
  if (previous !== undefined) subtractExcerptResultObservation(previous, state);
  state.coverageReserves.delete(scopePath);
  state.elapsedBudgetBlocked ||= excerptTaskStoppedByDeadline(task);
  consumeExcerptTaskBytes(scopePath, result, state);
  const merged = mergeExcerptResult(previous, result);
  retainExcerptResultObservation(scopePath, merged, state);
  if (result === undefined || result.windows.length === 0) {
    if (task.omissionReason !== undefined)
      state.omitted.push({ scopePath, reason: task.omissionReason, omittedAtMs: inputs.nowMs() });
    return;
  }
  state.anchoredWindowCount += result.anchoredWindowCount;
  state.excerpts.set(scopePath, merged?.windows ?? result.windows);
}

function consumeExcerptTaskBytes(
  scopePath: string,
  result: ReadPathExcerptWindowsResult | undefined,
  state: ExcerptWaveState,
): void {
  const bytesConsumed = result?.bytesConsumed ?? 0;
  state.remainingBytes -= bytesConsumed;
  state.bytesConsumed += bytesConsumed;
  if (bytesConsumed > 0) state.readPaths.add(scopePath);
  if (result?.invalidatesPrevious === true) state.excerpts.delete(scopePath);
}

function retainExcerptResultObservation(
  scopePath: string,
  merged: ReadPathExcerptWindowsResult | undefined,
  state: ExcerptWaveState,
): void {
  if (merged === undefined) return;
  state.pathResults.set(scopePath, merged);
  appendExcerptQueueObservation(merged, state);
  state.omittedWindowCount += observedExcerptOmissionCount(merged);
  state.truncatedWindowCount += merged.truncatedWindowCount;
}

function reserveInitialExcerptOpportunities(
  paths: readonly string[],
  inputs: ExcerptInputs,
  state: ExcerptWaveState,
): void {
  const reserved = [...state.coverageReserves.values()].reduce((sum, bytes) => sum + bytes, 0);
  const portions = excerptWaveGrants(paths, Math.max(0, state.remainingBytes - reserved), inputs);
  for (const [index, path] of paths.entries())
    state.coverageReserves.set(
      path,
      (state.coverageReserves.get(path) ?? 0) + (portions[index] ?? 0),
    );
}

function subtractExcerptResultObservation(
  result: ReadPathExcerptWindowsResult,
  state: ExcerptWaveState,
): void {
  state.omittedWindowCount -= observedExcerptOmissionCount(result);
  state.truncatedWindowCount -= result.truncatedWindowCount;
  if (result.ordinaryRangeCount === undefined) return;
  state.ordinaryRangeCount = (state.ordinaryRangeCount ?? 0) - result.ordinaryRangeCount;
  state.ordinaryServedRangeCount =
    (state.ordinaryServedRangeCount ?? 0) - (result.ordinaryServedRangeCount ?? 0);
  state.deferredDefinitionRangeCount =
    (state.deferredDefinitionRangeCount ?? 0) - (result.deferredDefinitionRangeCount ?? 0);
}

function observedExcerptOmissionCount(result: ReadPathExcerptWindowsResult): number {
  return result.windows.length > 0
    ? result.omittedWindowCount
    : (result.unavailableRangeCount ?? 0);
}

function servedOrdinaryExcerptRanges(
  result: ReadPathExcerptWindowsResult,
  windows: readonly ExcerptWindow[],
): number | undefined {
  return result.ordinaryWindows?.filter((range) =>
    windows.some((view) => view.content.length > 0 && overlappingLineWindows(range, view)),
  ).length;
}

function mergeExcerptResult(
  previous: ReadPathExcerptWindowsResult | undefined,
  result: ReadPathExcerptWindowsResult | undefined,
): ReadPathExcerptWindowsResult | undefined {
  if (previous === undefined || result?.invalidatesPrevious === true) return result;
  if (result === undefined) return previous;
  const unique = new Map(
    [...previous.windows, ...result.windows].map((view) => [excerptWindowKey(view), view]),
  );
  const windows = [...unique.values()];
  return {
    ...result,
    windows,
    processedRanges: [...(previous.processedRanges ?? []), ...(result.processedRanges ?? [])],
    completedRanges: result.completedRanges,
    truncatedWindowCount: previous.truncatedWindowCount + result.truncatedWindowCount,
    omittedWindowCount: result.omittedWindowCount + (previous.unavailableRangeCount ?? 0),
    unavailableRangeCount:
      (previous.unavailableRangeCount ?? 0) + (result.unavailableRangeCount ?? 0),
    ordinaryServedRangeCount: servedOrdinaryExcerptRanges(result, windows),
    queryFacetObservation: mergeQueryFacetObservation(previous, result),
  };
}

function mergeQueryFacetObservation(
  previous: ReadPathExcerptWindowsResult,
  result: ReadPathExcerptWindowsResult,
): ReadExcerptResult["queryFacetObservation"] {
  const observations = [previous.queryFacetObservation, result.queryFacetObservation].filter(
    (observation) => observation !== undefined,
  );
  if (observations.length === 0) return undefined;
  return {
    plannedGroups: [...new Set(observations.flatMap((observation) => observation.plannedGroups))],
    servedGroups: [...new Set(observations.flatMap((observation) => observation.servedGroups))],
  };
}

// The next wave depends on the bytes and deadline left after the preceding reads settle.
// A lazy iterator retains one wave and lets the asynchronous consumer apply backpressure.
function* pendingExcerptWaves(
  paths: readonly string[],
  inputs: ExcerptInputs,
  state: ExcerptWaveState,
): Generator<readonly string[]> {
  let next = 0;
  while (next < paths.length && state.remainingBytes > 0 && !state.elapsedBudgetBlocked) {
    throwIfCancelled(inputs.signal);
    if (inputs.nowMs() >= inputs.deadlineAtMs) {
      state.elapsedBudgetBlocked = true;
      break;
    }
    const slots = Math.min(
      8,
      paths.length - next,
      Math.max(1, Math.floor(state.remainingBytes / MAX_EXCERPT_WINDOW_BYTES)),
    );
    const wave = paths.slice(next, next + slots);
    yield wave;
    next += wave.length;
  }
  if (next < paths.length && state.remainingBytes <= 0) {
    state.byteBudgetOmittedPaths = paths
      .slice(next)
      .filter((path) => !state.excerpts.get(path)?.some((view) => view.content.length > 0));
    state.uncertainty.push(budgetClipped("budget-exhausted on excerptBytes", inputs.nowMs()));
  }
}

async function readExcerptWaves(
  paths: readonly string[],
  inputs: ExcerptInputs,
  state: ExcerptWaveState,
): Promise<void> {
  for await (const results of iterateSequentialResults(
    pendingExcerptWaves(paths, inputs, state),
    (wave) => {
      const grants = coverageExcerptWaveGrants(wave, state, inputs);
      return mapWithConcurrency(wave, 8, (scopePath, index) => {
        throwIfCancelled(inputs.signal);
        return readPathExcerptTask(scopePath, inputs, grants[index] ?? 0);
      });
    },
  ))
    appendExcerptWave(results, inputs, state);
}

function coverageExcerptWaveGrants(
  paths: readonly string[],
  state: ExcerptWaveState,
  inputs: ExcerptInputs,
): readonly number[] {
  const wave = new Set(paths);
  let reserved = 0;
  let future = 0;
  for (const [path, bytes] of state.coverageReserves) {
    if (wave.has(path)) reserved += bytes;
    else future += bytes;
  }
  const extra = excerptWaveGrants(
    paths,
    Math.max(0, state.remainingBytes - reserved - future),
    inputs,
  );
  return paths.map((path, index) => (state.coverageReserves.get(path) ?? 0) + (extra[index] ?? 0));
}

function excerptWaveGrants(
  paths: readonly string[],
  totalBytes: number,
  inputs: ExcerptInputs,
): readonly number[] {
  const known = paths.map((path) => inputs.knownFitFileBytes?.get(path));
  const knownBytes = known.reduce<number>((sum, bytes) => sum + (bytes ?? 0), 0);
  if (knownBytes > totalBytes || known.every((bytes) => bytes === undefined))
    return distributeByteBudget(totalBytes, paths.length);
  const remaining = distributeByteBudget(
    totalBytes - knownBytes,
    known.filter((bytes) => bytes === undefined).length,
  );
  let next = 0;
  return known.map((bytes) => bytes ?? remaining[next++] ?? 0);
}

// Internal seam: package-local tests drive the excerpt-read step with a scripted clock, which the
// whole-request path cannot do — every other phase reads the same clock, so a crossing aimed at one
// excerpt read would land somewhere else.
export function _readKeptExcerptsForTests(
  keptPaths: readonly string[],
  inputs: ExcerptInputs,
): Promise<ExcerptReadSummary> {
  return readKeptExcerpts(keptPaths, inputs);
}

function buildSearchScope(scope: SelectedScope, workspace: WorkspaceInfo): SearchScope {
  return {
    workspace,
    scopeId: scope.scopeId,
    relativePaths: scope.relativePaths,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// `scopePath` must already be admitted by `isCanonicalAllowedContainedPath`, which proves that the
// canonical relative path equals it under the platform's separator normalization.
function strongFileCacheIdentity(scopePath: string, stat: WorkspaceStat): string | undefined {
  if (
    !stat.isFile ||
    stat.isSymbolicLink ||
    stat.hardLinkCount !== 1 ||
    !isNonEmptyString(stat.fileIdentity) ||
    !isNonEmptyString(stat.mtimeNs) ||
    !isNonEmptyString(stat.ctimeNs)
  ) {
    return undefined;
  }
  return JSON.stringify({
    scopePath,
    canonicalRelativePath: scopePath,
    size: stat.size,
    fileIdentity: stat.fileIdentity,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    hardLinkCount: stat.hardLinkCount,
  });
}

async function fileStateCacheIdentity(
  keptPaths: readonly string[],
  searchScope: SearchScope,
  fs: WorkspaceFs,
  nowMs: () => number,
  deadlineAtMs: number,
  signal?: AbortSignal,
): Promise<PackCacheIdentity | undefined> {
  const identity: string[] = [];
  const guardedFs = cancellationGuardedWorkspaceFs(fs, signal);
  const readIdentity = (scopePath: string): Promise<string | undefined> => {
    throwIfCancelled(signal);
    if (nowMs() >= deadlineAtMs) return Promise.resolve(undefined);
    const target = canonicalContainedSearchPath(searchScope, guardedFs, scopePath);
    if (target === undefined) return Promise.resolve(undefined);
    throwIfCancelled(signal);
    if (nowMs() >= deadlineAtMs) return Promise.resolve(undefined);
    const stat = guardedFs.stat(target.path);
    // `target.realRelative` keeps the native separator, so on Windows comparing it with `scopePath`
    // again refused every nested file and the warm cache never hit (#4068); the admission above
    // already proved the two equal.
    const strongIdentity = strongFileCacheIdentity(scopePath, stat);
    if (strongIdentity === undefined) return Promise.resolve(undefined);
    return (identity.length + 1) % 64 === 0
      ? groundedSchedulingYield(signal).then(() => strongIdentity)
      : Promise.resolve(strongIdentity);
  };
  try {
    for await (const strongIdentity of iterateSequentialResults(keptPaths, readIdentity)) {
      if (strongIdentity === undefined) return undefined;
      identity.push(strongIdentity);
    }
  } catch (error) {
    rethrowMetadataCancellation(error);
    return undefined;
  }
  if (nowMs() >= deadlineAtMs) return undefined;
  return identity.sort((left, right) => left.localeCompare(right));
}

// Internal mutation seam: package-local tests pin cancellation between synchronous cache-identity
// probes without exposing this implementation detail from the server package root.
export async function _fileStateCacheIdentityForTests(
  keptPaths: readonly string[],
  searchScope: SearchScope,
  fs: WorkspaceFs,
  nowMs: () => number,
  deadlineAtMs: number,
  signal: AbortSignal | undefined,
): Promise<readonly string[] | undefined> {
  return fileStateCacheIdentity(keptPaths, searchScope, fs, nowMs, deadlineAtMs, signal);
}

async function groundedSchedulingYield(signal?: AbortSignal): Promise<void> {
  // Scheduling batches bound event-loop monopolization, not eligible paths or cache coverage.
  await new Promise<void>((resolve) => setImmediate(resolve));
  throwIfCancelled(signal);
}

interface GovernedRetrievalPlanResult {
  readonly plan: ExplorationPlan;
  readonly governor: GovernorState | undefined;
}

function canAnswerUnanchoredAssessment(
  plan: ExplorationPlan,
  policy: OwnAssessmentPolicy | undefined,
): boolean {
  return (
    policy === "allowed" &&
    (plan.clarification?.reason === "no-anchors" || plan.clarification?.reason === "too-generic")
  );
}

function createGovernedRetrievalPlan(
  input: OrchestratorInput,
  nowMs: () => number,
  progress: ConnectedContextProgress,
  ownAssessmentPolicy: OwnAssessmentPolicy | undefined,
): GovernedRetrievalPlanResult {
  const planned = planAndGovern(
    {
      scope: input.scope,
      query: input.query,
      ...(input.budget === undefined ? {} : { budget: input.budget }),
      ...(input.assistantReferents === undefined ? {} : { references: input.assistantReferents }),
      ...(input.previousRetrievalIntent === undefined
        ? {}
        : { previousRetrievalIntent: input.previousRetrievalIntent }),
    },
    { nowMs },
  );
  const { plan } = planned;
  progress.plan = plan;
  if (plan.state !== "ready") {
    if (canAnswerUnanchoredAssessment(plan, ownAssessmentPolicy))
      return { plan, governor: undefined };
    if (plan.clarification !== undefined) {
      throw new ClarificationNeededError(plan.clarification);
    }
    throw new ClarificationNeededError({
      reason: "scope-invalid",
      suggestedQuestions: ["Reselect files or a directory before asking."],
      minimumAnchorCount: 0,
    });
  }
  if (planned.governor === undefined) {
    throw new Error("ready exploration plan did not produce a budget governor");
  }
  return { plan, governor: planned.governor };
}

interface AssembleGroundedPackInputs {
  readonly sourceProgress: ConnectedContextProgress;
  readonly worktreeRecency?: WorktreeRecencyResult | undefined;
  readonly recordSymbolReadFailure: SymbolReadFailureObserver;
  readonly recordMetadataUnavailable: MetadataFailureObserver;
  readonly input: OrchestratorInput;
  readonly deps: OrchestratorDeps;
  readonly plan: ExplorationPlan;
  readonly rings: RingRunSummary;
  readonly searchScope: SearchScope;
  readonly fs: WorkspaceFs;
  // The request's plain, unwrapped fs — used only for project-metadata discovery (#3347 P1), which
  // is not bound to `structuralContexts` and must keep making its own real, individually observable
  // reads rather than the ring-retrieval discovery cache `fs` may carry.
  readonly metadataFs: WorkspaceFs;
  readonly nowMs: () => number;
  readonly structuralContexts: StructuralRequestContextPool;
  readonly workspaceIndex: WorkspaceIndex | undefined;
  readonly deadlineAtMs: number;
  readonly hasGitMetadata: boolean;
}

interface EmptyGroundedPackInputs {
  readonly input: OrchestratorInput;
  readonly deps: OrchestratorDeps;
  readonly plan: ExplorationPlan;
  readonly governor: GovernorState;
  readonly nowMs: () => number;
  readonly stopReason: string;
}

interface GroundedPackCacheLookupInputs {
  readonly input: OrchestratorInput;
  readonly plan: ExplorationPlan;
  readonly rings: RingRunSummary;
  readonly atoms: readonly EvidenceAtom[];
  readonly ordered: CandidateOrdering;
  readonly cacheIdentity: PackCacheIdentity | undefined;
  readonly initialUsage: ExplorationUsage;
  readonly assembleOptions: AssembleOptionsForGroundedPack;
}

interface AssembleOptionsForGroundedPack {
  readonly maxBytesPerExcerptByPath?: ReadonlyMap<string, number>;
  readonly includeSurroundingContext: boolean;
  readonly nowMs: () => number;
  readonly microIndex?: MicroIndex;
  readonly reranker?: RerankerSeam;
}

function knownFitAssembleOptions(
  options: AssembleOptionsForGroundedPack,
  rings: RingRunSummary,
): AssembleOptionsForGroundedPack {
  return rings.knownFitFileBytes === undefined
    ? options
    : { ...options, maxBytesPerExcerptByPath: rings.knownFitFileBytes };
}

function deadlineBoundMicroIndex(
  index: MicroIndex,
  nowMs: () => number,
  deadlineAtMs: number,
): MicroIndex {
  const canStart = (): boolean => nowMs() < deadlineAtMs;
  return {
    get: (key): ConnectedContextPack | undefined => (canStart() ? index.get(key) : undefined),
    set: (key, pack): void => {
      if (canStart()) index.set(key, pack);
    },
    delete: index.delete.bind(index),
    clear: index.clear.bind(index),
    size: index.size.bind(index),
  };
}

function assembleOptionsFor(
  deps: OrchestratorDeps,
  nowMs: () => number,
  includeMicroIndex: boolean,
  deadlineAtMs?: number,
): AssembleOptionsForGroundedPack {
  const microIndex =
    deps.microIndex === undefined || deadlineAtMs === undefined
      ? deps.microIndex
      : deadlineBoundMicroIndex(deps.microIndex, nowMs, deadlineAtMs);
  return {
    nowMs,
    includeSurroundingContext: true,
    ...(includeMicroIndex && microIndex !== undefined ? { microIndex } : {}),
  };
}

interface PreparedPackAssembly {
  readonly selection: ContextSelectionDiagnostics;
  readonly priorityPaths: ReadonlySet<string>;
  readonly rerankerDiagnostics?: GroundedRerankerDiagnostics | undefined;
  readonly rerankFailure?: unknown;
  readonly reusedEvidenceAtomCount: number;
  readonly atoms: readonly EvidenceAtom[];
  readonly initialUsage: ExplorationUsage;
  readonly ordered: CandidateOrdering;
  readonly atomsByPath: ReadonlyMap<string, readonly EvidenceAtom[]>;
  readonly evidenceUncertainty: readonly UncertaintyMarker[];
  readonly keptPaths: readonly string[];
}

interface FinalContextPackInputs {
  readonly sourceProgress: ConnectedContextProgress;
  readonly input: OrchestratorInput;
  readonly plan: ExplorationPlan;
  readonly rings: RingRunSummary;
  readonly prepared: PreparedPackAssembly;
  readonly excerptReads: ExcerptReadSummary;
  readonly documentEvidence: DocumentEvidenceResult;
  readonly cacheIdentity: PackCacheIdentity | undefined;
  readonly cacheKey: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly assembleOptions: AssembleOptionsForGroundedPack;
}

// Document paths are disjoint from code excerpt paths (documents are excluded from the code-first
// selected-file atoms), so a plain copy-merge never overwrites a code excerpt.
function mergeExcerptSources(
  base: ReadonlyMap<string, readonly ExcerptWindow[]>,
  documents: ReadonlyMap<string, readonly ExcerptWindow[]>,
): ReadonlyMap<string, readonly ExcerptWindow[]> {
  if (documents.size === 0) {
    return base;
  }
  const merged = new Map<string, readonly ExcerptWindow[]>(base);
  for (const [scopePath, windows] of documents) {
    merged.set(scopePath, windows);
  }
  return merged;
}

async function assembleEmptyGroundedPack({
  input,
  deps,
  plan,
  governor,
  nowMs,
  stopReason,
}: EmptyGroundedPackInputs): Promise<ConnectedContextPack> {
  // An empty pack has nothing to rerank or cache. Keeping both seams out also ensures a request
  // stopped before workspace IO cannot start unrelated external work during empty-pack assembly.
  const assembleOptions = assembleOptionsFor(deps, nowMs, false);
  const assemble = await assembleContextPack(
    {
      scope: input.scope,
      query: input.query,
      budget: plan.budget,
      atoms: [],
      ranked: [],
      omittedFromRanking: [],
      excerpts: new Map(),
      initialUsage: clampUsageToBudget(governor.usage, plan.budget),
      initialUncertainty: [budgetClipped(stopReason, nowMs())],
    },
    assembleOptions,
  );
  return assemble.pack;
}

function groundedPackCacheKey({
  input,
  plan,
  rings,
  atoms,
  ordered,
  cacheIdentity,
  initialUsage,
  assembleOptions,
}: GroundedPackCacheLookupInputs): string | undefined {
  if (assembleOptions.microIndex === undefined || cacheIdentity === undefined) {
    return undefined;
  }
  const key = contextPackIndexKey(
    {
      scope: input.scope,
      query: input.query,
      budget: plan.budget,
      atoms,
      ranked: ordered.kept,
      omittedFromRanking: [...rings.omitted, ...ordered.omitted],
      excerpts: new Map(),
      cacheIdentity,
      initialUsage,
      diagnostics: rings.diagnostics,
      initialUncertainty: rings.uncertainty,
    },
    knownFitAssembleOptions(assembleOptions, rings),
  );
  return key;
}

function selectPackAtoms(
  atoms: readonly EvidenceAtom[],
  selectedPaths: ReadonlySet<string>,
  input: OrchestratorInput,
  plan: ExplorationPlan,
): readonly EvidenceAtom[] {
  const targetDecision =
    plan.targetDecision ?? resolveQueryTargetDecision(input.query, plan.anchors);
  return selectGroundedEvidenceAtoms(
    atoms,
    selectedPaths,
    input.scope.scopeId,
    targetDecision.definitionRequested,
  );
}

function primaryCandidateFilter(rings: RingRunSummary): typeof DEFAULT_FILTER_OPTIONS {
  const certifiedPaths = new Set([...primaryContentPaths(rings), ...explicitSelectionPaths(rings)]);
  return {
    ...DEFAULT_FILTER_OPTIONS,
    minScoreExemptPaths: certifiedPaths,
    generatedExemptPaths: certifiedPaths,
    maxKept: new Set(rings.atoms.map((atom) => atom.scopePath)).size,
  };
}

// #4458: previous-answer paths the current question does not itself name or evidence. They stay
// admitted and prioritized, but they never replace the question's own keep-one evidence.
function continuityOnlyPaths(rings: RingRunSummary): ReadonlySet<string> {
  const selections = rings.explicitAdmission?.selections ?? [];
  const owned = new Set([
    ...selections
      .filter((selection) => selection.origin !== "assistant")
      .map((selection) => selection.path),
    ...primaryContentPaths(rings),
  ]);
  return new Set(
    selections
      .filter((selection) => selection.origin === "assistant" && !owned.has(selection.path))
      .map((selection) => selection.path),
  );
}

function explicitSelectionPaths(rings: RingRunSummary): ReadonlySet<string> {
  return new Set(
    rings.atoms
      .filter((atom) => atom.provenance.tool === "repo.selectedFile")
      .map((atom) => atom.scopePath),
  );
}

// A document inside a connected folder belongs to extraction as well: bytes of a damaged PDF that
// happen to decode as text are not evidence (#4757).
function explicitDocumentPaths(
  atoms: readonly EvidenceAtom[],
  scope: SelectedScope,
): readonly string[] {
  if (scope.explicitConnection !== true) return [];
  return scope.kind === "files"
    ? scope.relativePaths.filter(isConnectedDocumentPath)
    : atoms.map((atom) => atom.scopePath).filter(isExtractableConnectedDocumentPath);
}

function codeEvidenceAtoms(
  atoms: readonly EvidenceAtom[],
  scope: SelectedScope,
  admission: ExplicitPathAdmission | undefined,
): readonly EvidenceAtom[] {
  // Explicit documents belong to extraction, including its unsupported diagnostics. Keep them
  // off the code excerpt path before merging that exclusively document-owned result.
  const paths = new Set([
    ...explicitDocumentPaths(atoms, scope),
    ...(admission?.selections
      .map((selection) => selection.path)
      .filter(isExtractableConnectedDocumentPath) ?? []),
  ]);
  return atoms.filter((atom) => !paths.has(atom.scopePath));
}

function selectionEvidencePaths(
  input: OrchestratorInput,
  plan: ExplorationPlan,
  rings: RingRunSummary,
): ReadonlySet<string> {
  const paths = new Set([...primaryContentPaths(rings), ...explicitSelectionPaths(rings)]);
  const decision = plan.targetDecision ?? resolveQueryTargetDecision(input.query, plan.anchors);
  if (decision.kind === "contextual") {
    for (const atom of rings.atoms) {
      if (atom.lineRange !== undefined && atom.provenance.tool.startsWith("repo.semanticSearch:"))
        paths.add(atom.scopePath);
    }
  }
  // This changes only relative selection, after normal absolute-score filtering. Semantic
  // context remains secondary and cannot certify literal presence or declaration discovery.
  return paths;
}

function rankingEvidence(
  input: OrchestratorInput,
  rings: RingRunSummary,
): Pick<PreparedPackAssembly, "atoms" | "reusedEvidenceAtomCount"> {
  const sourceAtoms = codeEvidenceAtoms(rings.atoms, input.scope, rings.explicitAdmission);
  const atoms: EvidenceAtom[] = [];
  const seen = new Set<string>();
  for (const atom of sourceAtoms) pushUniqueAtom(atoms, seen, atom);
  return {
    atoms,
    reusedEvidenceAtomCount:
      (rings.reusedEvidenceAtomCount ?? 0) + sourceAtoms.length - atoms.length,
  };
}

function rankEligibleEvidencePool(
  input: OrchestratorInput,
  plan: ExplorationPlan,
  rings: RingRunSummary,
  atoms: readonly EvidenceAtom[],
  nowMs: () => number,
  hasGitMetadata: boolean,
  recentPaths: readonly string[],
): ReturnType<typeof rankCandidates> {
  return rankCandidates(
    {
      atoms,
      anchors: primaryRankingAnchors(input, plan),
      ...(plan.references === undefined ? {} : { references: plan.references }),
      context: { retrievalIntent: effectiveRetrievalIntent(plan) },
      hints: { recentPaths, ...(hasGitMetadata ? {} : { generatedPathPatterns: [] }) },
    },
    { nowMs, filter: { ...primaryCandidateFilter(rings), minScore: 0 } },
  );
}

function finalCandidateFilter(
  args: AssembleGroundedPackInputs,
  rings: RingRunSummary,
  atoms: readonly EvidenceAtom[],
  reranker: PreselectionRerankerResult,
): FilterOptions {
  return {
    ...primaryCandidateFilter(rings),
    minScore:
      args.input.scope.kind === "files"
        ? 0
        : absoluteRelevanceFloor(weightsForIntent(effectiveRetrievalIntent(args.plan))),
    continuityOnlyPaths: continuityOnlyPaths(rings),
    nowMs: args.nowMs,
    fallbackOrder: reranker.reranked
      ? []
      : currentContextualFallbackOrder(rings.contextualFallbackCandidates ?? [], atoms),
    fallbackPeerGroups: reranker.reranked
      ? undefined
      : currentContextualFallbackGroups(rings.contextualFallbackCandidates ?? [], atoms),
  };
}

function selectRankedEvidencePool(
  args: AssembleGroundedPackInputs,
  rings: RingRunSummary,
  atoms: readonly EvidenceAtom[],
  ranking: ReturnType<typeof rankCandidates>,
  reranker: PreselectionRerankerResult,
): Pick<PreparedPackAssembly, "ordered" | "selection" | "priorityPaths"> {
  const { input, plan, nowMs } = args;
  const options = finalCandidateFilter(args, rings, atoms, reranker);
  const filtered = filterCandidates(
    reranker.candidates.map((candidate) => ({ candidate, generatedHint: false, duplicate: false })),
    options,
  );
  const refined = refineCandidateOrdering(
    filtered.kept,
    [...ranking.omitted, ...filtered.omitted],
    input.query,
    planSearchAnchors(plan),
    rings.diagnostics,
    nowMs(),
    explicitSelectionPaths(rings),
  );
  const selectionInput = {
    ...refined,
    priorityPaths: mergedSelectionPriorities(refined, rings),
    scopeKind: input.scope.kind,
    protectedContentPaths: selectionEvidencePaths(input, plan, rings),
    pathOnlyPaths: pathOnlyEvidencePaths(atoms),
    filesReadMax: plan.budget.filesReadMax,
    nowMs: nowMs(),
  };
  const ordered = selectGroundedCandidateFiles(selectionInput);
  return {
    ordered: { ...ordered, rankingObservation: refined.rankingObservation },
    priorityPaths: selectionInput.priorityPaths,
    selection: selectionQuality({
      candidates: reranker.candidates,
      selected: ordered.kept,
      absoluteFloor: options.minScore,
      fallbackOrder: options.fallbackOrder,
      continuityOnlyPaths: options.continuityOnlyPaths,
      minScoreExemptPaths: options.minScoreExemptPaths ?? new Set(),
      scopeKind: input.scope.kind,
      relative: ordinaryRelativeFloor(selectionInput),
      reranker,
    }),
  };
}

function rerankPreparedEvidence(
  args: AssembleGroundedPackInputs,
  rings: RingRunSummary,
  atoms: readonly EvidenceAtom[],
  ranking: ReturnType<typeof rankCandidates>,
): Promise<PreselectionRerankerResult> {
  const { plan, deps, nowMs, deadlineAtMs } = args;
  return rerankGroundedCandidates({
    reranker: deps.contextPackReranker,
    candidates: ranking.kept,
    atomsByPath: groupEvidenceAtomsByPath(atoms),
    budget: plan.budget,
    usage: clampUsageToBudget(rings.governor.usage, plan.budget),
    nowMs,
    deadlineAtMs,
    signal: deps.signal,
    literal: plan.targetDecision?.kind === "literal-search",
  });
}

async function preparePackAssembly(
  args: AssembleGroundedPackInputs,
  rings: RingRunSummary,
): Promise<PreparedPackAssembly> {
  const { input, plan, nowMs } = args;
  const { atoms, reusedEvidenceAtomCount } = rankingEvidence(input, rings);
  const ranking = rankEligibleEvidencePool(
    input,
    plan,
    rings,
    atoms,
    nowMs,
    args.hasGitMetadata,
    args.worktreeRecency?.paths.map((path) => path.path) ?? [],
  );
  const reranker = await rerankPreparedEvidence(args, rings, atoms, ranking);
  const { ordered, selection, priorityPaths } = selectRankedEvidencePool(
    args,
    rings,
    atoms,
    ranking,
    reranker,
  );
  const selectedPaths = new Set(ordered.kept.map((candidate) => candidate.scopePath));
  const selectedAtoms = selectPackAtoms(atoms, selectedPaths, input, plan);
  return {
    atoms: selectedAtoms,
    reusedEvidenceAtomCount,
    initialUsage: clampUsageToBudget(reranker.usage, plan.budget),
    ordered,
    selection,
    priorityPaths,
    rerankerDiagnostics: reranker.diagnostics,
    rerankFailure: reranker.failure,
    atomsByPath: groupEvidenceAtomsByPath(selectedAtoms),
    evidenceUncertainty: [
      ...(selectedAtoms.length === 0 || ordered.kept.length === 0 ? [noEvidence(nowMs())] : []),
      ...(selection.selectionConfidence === "low" ? [lowConfidenceSelectionMarker(nowMs())] : []),
    ],
    keptPaths: ordered.kept.map((candidate) => candidate.scopePath),
  };
}

function mergedSelectionPriorities(
  refined: CandidateOrdering,
  rings: RingRunSummary,
): ReadonlySet<string> {
  return new Set([...(refined.priorityPaths ?? []), ...explicitSelectionPaths(rings)]);
}

function afterExcerptReadOmissions(
  ordered: CandidateOrdering,
  reads: ExcerptReadSummary,
  nowMs: number,
): CandidateOrdering {
  const entries = [
    ...(reads.omitted ?? []),
    ...(reads.byteBudgetOmittedPaths ?? []).map((scopePath): OmittedContextEntry => ({
      scopePath,
      reason: "budget-exhausted",
      omittedAtMs: nowMs,
    })),
  ];
  if (entries.length === 0) return ordered;
  const omitted = new Set(entries.map((entry) => entry.scopePath));
  return {
    kept: ordered.kept.filter((candidate) => !omitted.has(candidate.scopePath)),
    omitted: [...ordered.omitted, ...entries],
  };
}

async function assemblePackFromReads(
  inputs: FinalContextPackInputs,
): Promise<ConnectedContextPack> {
  const { input, plan, rings, prepared, excerptReads, documentEvidence, assembleOptions } = inputs;
  const excerpts = mergeExcerptSources(excerptReads.excerpts, documentEvidence.excerpts);
  const ordered = afterExcerptReadOmissions(
    prepared.ordered,
    excerptReads,
    assembleOptions.nowMs(),
  );
  // Connected documents are owned exclusively by the bounded document-extraction path: they either
  // surface as document evidence or as a precise document diagnostic. The code-first lexical scan
  // also sees them as binary candidates, so strip any document-path omission it produced to avoid a
  // path that is both a selected file and an omitted entry (which the pack validator rejects).
  const codeOmitted = [...rings.omitted, ...ordered.omitted].filter(
    (entry) =>
      !documentEvidence.candidates.some((candidate) => candidate.scopePath === entry.scopePath) &&
      !documentEvidence.omitted.some((omitted) => omitted.scopePath === entry.scopePath),
  );
  const assemble = await assembleContextPack(
    {
      scope: input.scope,
      query: input.query,
      budget: plan.budget,
      atoms: [
        ...atomsForCurrentReadWindows(prepared.atoms, excerptReads, input.scope.scopeId),
        ...documentEvidence.atoms,
      ],
      ranked: [...ordered.kept, ...documentEvidence.candidates],
      omittedFromRanking: [...codeOmitted, ...documentEvidence.omitted],
      excerpts,
      initialUsage: prepared.initialUsage,
      diagnostics: { rankedCandidates: [], ...rings.diagnostics, selection: prepared.selection },
      initialUncertainty: [
        ...rings.uncertainty,
        ...excerptReads.uncertainty,
        ...prepared.evidenceUncertainty,
        ...documentEvidence.uncertainty,
        ...missingExcerptEvidence(prepared, excerpts.size, assembleOptions.nowMs()),
      ],
    },
    withoutMicroIndex(knownFitAssembleOptions(assembleOptions, rings)),
  );
  const pack = withRetrievalSourceDiagnostics(
    withExcerptReadUsage(assemble.pack, prepared.initialUsage, excerptReads, documentEvidence),
    inputs.sourceProgress,
    assembleOptions.nowMs(),
  );
  cacheAssembledGroundedPack(inputs, pack);
  return pack;
}

function withExcerptReadUsage(
  pack: ConnectedContextPack,
  initialUsage: ExplorationUsage,
  reads: ExcerptReadSummary,
  documentEvidence: DocumentEvidenceResult,
): ConnectedContextPack {
  const documents = documentProjectionUsage(documentEvidence.excerpts);
  return {
    ...pack,
    usage: {
      ...pack.usage,
      filesRead: Math.max(
        pack.usage.filesRead,
        initialUsage.filesRead + (reads.filesRead ?? 0) + documents.filesRead,
      ),
      excerptBytes: Math.max(
        pack.usage.excerptBytes,
        initialUsage.excerptBytes + (reads.bytesConsumed ?? 0) + documents.excerptBytes,
      ),
    },
  };
}

function atomsForCurrentReadWindows(
  atoms: readonly EvidenceAtom[],
  reads: ExcerptReadSummary,
  scopeId: string,
): readonly EvidenceAtom[] {
  return atoms.map((atom) => {
    const windows = reads.excerpts.get(atom.scopePath);
    if (
      atom.provenance.tool !== "repo.selectedFile" ||
      atom.lineRange === undefined ||
      !windows?.length ||
      windows.some((window) => windowContainsAtom(window, atom))
    )
      return atom;
    // The selected path was freshly read, but its old location no longer exists. Preserve only
    // its unlocated navigation hint; the assembler authenticates the actual returned windows.
    return {
      ...atom,
      lineRange: undefined,
      stableId: evidenceAtomStableId({
        scopeId,
        scopePath: atom.scopePath,
        lineRange: undefined,
        provenanceKind: atom.provenance.kind,
        provenanceTool: atom.provenance.tool,
        queryFingerprint: atom.provenance.queryFingerprint,
      }),
    };
  });
}

function missingExcerptEvidence(
  prepared: PreparedPackAssembly,
  count: number,
  nowMs: number,
): readonly UncertaintyMarker[] {
  return count === 0 &&
    !prepared.evidenceUncertainty.some((marker) => marker.kind === "no-evidence")
    ? [noEvidence(nowMs)]
    : [];
}

function cacheAssembledGroundedPack(
  inputs: FinalContextPackInputs,
  pack: ConnectedContextPack,
): void {
  throwIfCancelled(inputs.signal);
  if (
    inputs.cacheIdentity === undefined ||
    inputs.cacheKey === undefined ||
    inputs.excerptReads.elapsedBudgetBlocked ||
    (inputs.excerptReads.omitted?.length ?? 0) !== 0
  )
    return;
  inputs.assembleOptions.microIndex?.set(inputs.cacheKey, pack);
}

function withoutMicroIndex(
  options: AssembleOptionsForGroundedPack,
): AssembleOptionsForGroundedPack {
  const { microIndex, ...uncached } = options;
  return microIndex === undefined ? options : uncached;
}

function finishAugmentationBudget(
  rings: RingRunSummary,
  budget: AugmentationBudgetMeter,
): RingRunSummary {
  const result = budget.finish(rings.governor);
  return {
    ...rings,
    governor: result.governor,
    uncertainty: dedupeUncertainty([
      ...rings.uncertainty,
      ...(result.marker === undefined ? [] : [result.marker]),
    ]),
  };
}

function discoveredTraceGraphContext(
  args: AssembleGroundedPackInputs,
): Pick<
  Parameters<typeof collectDiscoveredSymbolTraceEvidence>[0],
  "requestContext" | "graphSearchLimits"
> {
  let graphSearchLimits: SearchLimits = GROUNDED_TRACE_SEARCH_LIMITS;
  if (contextualDiscoveredSymbolTraceRequested(args.input.query, planSearchAnchors(args.plan))) {
    graphSearchLimits =
      args.plan.rings.find((ring) => ring.kind === "structural")?.searchLimits ?? graphSearchLimits;
  }
  return {
    requestContext: args.structuralContexts.forLimits(graphSearchLimits),
    graphSearchLimits,
  };
}

async function discoveredTraceForAugmentation(
  args: AssembleGroundedPackInputs,
  rings: RingRunSummary,
  budget: AugmentationBudgetMeter,
): Promise<DeterministicContextEvidence> {
  if (!budget.canContinue() || rings.verifiedDefinitionContext === true)
    return { atoms: [], uncertainty: [] };
  const { input, deps, plan, searchScope, fs, nowMs, workspaceIndex, deadlineAtMs } = args;
  return availableStructuralEvidence(
    {
      ...deterministicEvidenceObservers(args),
      searchScope,
      metadataFs: args.metadataFs,
      deadlineAtMs,
      nowMs,
      signal: deps.signal,
    },
    () =>
      collectDiscoveredSymbolTraceEvidence({
        scope: input.scope,
        query: input.query,
        anchors: planSearchAnchors(plan),
        retrievalIntent: plan.retrievalIntent,
        searchScope,
        fs,
        nowMs,
        atoms: rings.atoms,
        signal: deps.signal,
        workspaceIndex,
        ...discoveredTraceGraphContext(args),
        deadlineAtMs,
        tryReserveSearchCall: budget.tryReserveSearchCall,
      }),
  );
}

function markAugmentationSkipped(
  rings: RingRunSummary,
  reason: RingSkipReason | "budget-exhausted",
): void {
  if (rings.decisions === undefined) return;
  rings.decisions.augmentationDisposition = "skipped";
  rings.decisions.augmentationSkipped = true;
  rings.decisions.augmentationSkipReason = reason;
}

function markAugmentationUsed(rings: RingRunSummary): void {
  if (rings.decisions !== undefined) rings.decisions.augmentationDisposition = "used";
}

function recordAugmentationSkip(args: AssembleGroundedPackInputs, rings: RingRunSummary): boolean {
  if (rings.decisions?.ringSkipReasons.includes("explicit-target-unavailable")) {
    markAugmentationSkipped(rings, "explicit-target-unavailable");
    return true;
  }
  const decision =
    args.plan.targetDecision ?? resolveQueryTargetDecision(args.input.query, args.plan.anchors);
  if (hasVerifiedTargetContext(args.input.query, decision, args.plan.retrievalIntent, rings)) {
    markAugmentationSkipped(rings, "verified-target-context");
    return true;
  }
  const reason = lookupAugmentationSkipReason(
    args.input.query,
    planSearchAnchors(args.plan),
    args.hasGitMetadata,
    rings.diagnostics,
    decision,
  );
  if (reason === undefined) return false;
  markAugmentationSkipped(rings, reason);
  return true;
}

function hasReadableScopeManifest(rings: RingRunSummary): boolean {
  return [...(rings.knownFitFileBytes?.keys() ?? [])].some((path) => isCanonicalMetadataFile(path));
}

async function augmentRingsWithDeterministicAtoms(
  args: AssembleGroundedPackInputs,
): Promise<RingRunSummary> {
  const { deps, plan, rings, searchScope, fs, nowMs, structuralContexts, deadlineAtMs } = args;
  const budget = createAugmentationBudgetMeter(plan, rings.governor, nowMs, deadlineAtMs);
  // Explicitly selected files are direct user scope, not another search. Preserve healthy files
  // when a planned ring consumed the search-call share (notably multi-source splits), while the
  // absolute deadline still prevents any new containment/stat work.
  const scopedRings =
    nowMs() < deadlineAtMs
      ? withExplicitScopeAtoms(rings, args.input, searchScope, fs, nowMs, deadlineAtMs, deps.signal)
      : rings;
  if (!budget.canContinue()) {
    markAugmentationSkipped(scopedRings, "budget-exhausted");
    return finishAugmentationBudget(scopedRings, budget);
  }
  if (recordAugmentationSkip(args, scopedRings))
    return finishAugmentationBudget(scopedRings, budget);
  const deterministicRings = await withDeterministicContextAtoms(scopedRings, {
    ...deterministicEvidenceObservers(args),
    readableScopeManifest: hasReadableScopeManifest(scopedRings),
    symbolDiscovery: scopedRings.symbolDiscovery,
    skipOptionalTrace: scopedRings.verifiedDefinitionContext === true,
    input: args.input,
    plan,
    searchScope,
    fs,
    metadataFs: args.metadataFs,
    nowMs,
    signal: deps.signal,
    structuralContexts,
    deadlineAtMs,
    budget,
  });
  const discoveredTrace = await discoveredTraceForAugmentation(args, deterministicRings, budget);
  return finishAugmentationBudget(
    {
      ...deterministicRings,
      atoms: [...deterministicRings.atoms, ...discoveredTrace.atoms],
      routeCoverage: discoveredTrace.routeCoverage,
      contextualDefinitionSeedCount: discoveredTrace.contextualDefinitionSeedCount,
      uncertainty: [...deterministicRings.uncertainty, ...discoveredTrace.uncertainty],
    },
    budget,
  );
}

interface GroundedAssemblyContext {
  readonly documentEvidence: DocumentEvidenceResult;
  readonly cached: ConnectedContextPack | undefined;
  readonly cacheIdentity: PackCacheIdentity | undefined;
  readonly cacheKey: string | undefined;
  readonly assembleOptions: AssembleOptionsForGroundedPack;
}

interface GroundedPackAssembly {
  readonly contextualDefinitionSeedCount?: number | undefined;
  readonly selectionObservation?: ContextSelectionDiagnostics | undefined;
  readonly rerankFailure?: unknown;
  readonly explicitObservation?: ExplicitPathObservation | undefined;
  readonly rankingObservation?: RankingSelectionObservation | undefined;
  readonly referenceObservation?: DiagnosticReferenceObservation | undefined;
  readonly explicitSelectionAtomCount?: number;
  readonly reusedEvidenceAtomCount?: number | undefined;
  readonly excerptObservation?: ExcerptReadObservation | undefined;
  readonly metadataRetention?: MetadataRetentionObservation | undefined;
  readonly readWindowCount?: number | undefined;
  readonly anchoredWindowCount?: number | undefined;
  readonly pack: ConnectedContextPack;
  readonly elapsedBudgetBlocked: boolean;
}

async function assemblyFileStateCacheIdentity(
  args: AssembleGroundedPackInputs,
  keptPaths: readonly string[],
): Promise<PackCacheIdentity | undefined> {
  const { searchScope, fs, nowMs, deadlineAtMs, deps } = args;
  return fileStateCacheIdentity(keptPaths, searchScope, fs, nowMs, deadlineAtMs, deps.signal);
}

// `fs` with the directory listings this request already read (#4757).
function replayingWorkspaceFs(
  fs: WorkspaceFs,
  listings: RequestDirectoryListings | undefined,
): WorkspaceFs {
  return listings === undefined
    ? fs
    : preserveOwnedRootAuthority(fs, { ...fs, ...listings.replaying(fs) });
}

// Bounded document extraction for explicit connections: the files a person selected (Issue #1285),
// the documents the question names, or the documents of a connected folder (#4757). Returns empty
// evidence when no document is involved, leaving the code-first path byte-identical.
async function connectedDocumentEvidence(
  args: AssembleGroundedPackInputs,
  augmentedRings: RingRunSummary,
  prepared: PreparedPackAssembly,
): Promise<DocumentEvidenceResult> {
  const { input, deps, plan, searchScope, fs, nowMs, deadlineAtMs } = args;
  const cache = new ConnectedDocumentCache();
  const request = { query: input.query, signal: deps.signal, deadlineAtMs, cache };
  const common = { ...request, searchScope, fs, nowMs };
  const named = documentSelectionScope(
    input.scope,
    augmentedRings.explicitAdmission,
    augmentedRings.focusDocumentPaths,
  );
  const folder = await selectFolderDocuments({
    ...common,
    fs: replayingWorkspaceFs(fs, args.sourceProgress.workspaceIoActivity?.directoryListings),
    scope: named,
    hasTextEvidence: prepared.keptPaths.length > 0,
    filesDiscovered: augmentedRings.diagnostics?.coverage?.filesDiscovered,
  });
  const evidence = await collectConnectedDocumentEvidence({
    ...common,
    scope: documentSelectionScope(named, undefined, folder.paths),
    budget: plan.budget,
    initialUsage: prepared.initialUsage,
  });
  logConnectedDocuments(deps.correlationId, input.scope.kind, folder, evidence);
  return evidence;
}

async function prepareGroundedAssembly(
  args: AssembleGroundedPackInputs,
  augmentedRings: RingRunSummary,
  prepared: PreparedPackAssembly,
): Promise<GroundedAssemblyContext> {
  const { input, deps, plan, nowMs, deadlineAtMs } = args;
  const documentEvidence = await connectedDocumentEvidence(args, augmentedRings, prepared);
  const hasDocumentEvidence =
    documentEvidence.atoms.length > 0 || documentEvidence.omitted.length > 0;
  const withinDeadline = nowMs() < deadlineAtMs;
  const cacheIdentity =
    deps.microIndex === undefined || hasDocumentEvidence || !withinDeadline
      ? undefined
      : await assemblyFileStateCacheIdentity(args, prepared.keptPaths);
  const canStartAssemblySeams = nowMs() < deadlineAtMs;
  const assembleOptions = assembleOptionsFor(
    deps,
    nowMs,
    !hasDocumentEvidence && canStartAssemblySeams,
    deadlineAtMs,
  );
  // The micro-index cache key does not model request-local document evidence, so a scope that
  // carried documents this run must not be served from (or written to) the shared cache.
  const cacheKey = hasDocumentEvidence
    ? undefined
    : groundedPackCacheKey({
        input,
        plan,
        rings: augmentedRings,
        atoms: prepared.atoms,
        ordered: prepared.ordered,
        cacheIdentity,
        initialUsage: prepared.initialUsage,
        assembleOptions,
      });
  const cached = cacheKey === undefined ? undefined : assembleOptions.microIndex?.get(cacheKey);
  return { documentEvidence, cached, cacheIdentity, cacheKey, assembleOptions };
}

function documentSelectionScope(
  scope: SelectedScope,
  admission: ExplicitPathAdmission | undefined,
  focusDocumentPaths: readonly string[] = [],
): SelectedScope {
  const paths = [
    ...(admission?.selections
      .map((selection) => selection.path)
      .filter(isExtractableConnectedDocumentPath) ?? []),
    ...focusDocumentPaths,
  ];
  if (paths.length === 0) return scope;
  return {
    ...scope,
    kind: "files",
    relativePaths: [...new Set([...(scope.kind === "files" ? scope.relativePaths : []), ...paths])],
    explicitConnection: true,
  };
}

// PR4-W1 (ADR-0055 D1): conditional diagnostics observer. When a ContextProfile is threaded
// through OrchestratorDeps, the fully assembled pack is enriched with an additive
// `diagnostics.contextBudget?`. The observer is pure and touches no field a prompt builder reads,
// so the wire output stays byte-identical (AC5). When the profile is absent, the pack is returned
// exactly as assembled — the unchanged-guarantee for legacy callers and existing tests.
function withGroundedContextDiagnostics(
  pack: ConnectedContextPack,
  deps: OrchestratorDeps,
): ConnectedContextPack {
  if (deps.contextProfile === undefined) {
    return pack;
  }
  return attachContextBudgetDiagnostics(pack, deps.contextProfile);
}

// #3347 P1: `ctx.cacheIdentity` is captured BEFORE the excerpt reads, and the pack cache key
// substitutes it for the excerpt content hashes (keiko-workflows' cacheExcerptIdentity). A file
// replaced between the capture and its read would therefore publish the REPLACEMENT's bytes under
// the ORIGINAL's identity, so a later request over the restored original would be served the
// replacement out of the micro-index. A per-read descriptor check cannot close this: it proves each
// individual read was self-consistent, not that every kept path still presents the identity the key
// claims. Re-derive the identity after the reads and keep it only when every kept path matches the
// one proven before them; on any mismatch — or an identity that can no longer be established at all
// — drop the identity so the pack is assembled but never inserted into the cache.
async function excerptBoundCacheIdentity(
  args: AssembleGroundedPackInputs,
  keptPaths: readonly string[],
  captured: PackCacheIdentity | undefined,
): Promise<PackCacheIdentity | undefined> {
  if (captured === undefined) return undefined;
  const current = await assemblyFileStateCacheIdentity(args, keptPaths);
  if (current === undefined) return undefined;
  if (current.length !== captured.length) return undefined;
  return current.every((entry, index) => entry === captured[index]) ? captured : undefined;
}

function excerptCapacityWithDocuments(
  initialUsage: ExplorationUsage,
  documents: DocumentEvidenceResult,
): ExplorationUsage {
  if (documents.excerpts.size === 0) return initialUsage;
  const usage = documentProjectionUsage(documents.excerpts);
  return {
    ...initialUsage,
    filesRead: initialUsage.filesRead + usage.filesRead,
    excerptBytes: initialUsage.excerptBytes + usage.excerptBytes,
  };
}

function groundedExcerptInputs(
  args: AssembleGroundedPackInputs,
  augmentedRings: RingRunSummary,
  prepared: PreparedPackAssembly,
  documentEvidence: DocumentEvidenceResult,
): ExcerptInputs {
  const { input, deps, plan, searchScope, fs, nowMs, deadlineAtMs } = args;
  return {
    query: input.query,
    routeCoverage: augmentedRings.routeCoverage,
    priorityPaths: prepared.priorityPaths,
    knownFitFileBytes: augmentedRings.knownFitFileBytes,
    searchScope,
    fs,
    budget: plan.budget,
    initialUsage: excerptCapacityWithDocuments(prepared.initialUsage, documentEvidence),
    atomsByPath: prepared.atomsByPath,
    anchors: plan.anchors.filter((anchor) => anchor.kind !== "path").map((anchor) => anchor.term),
    nowMs,
    signal: deps.signal,
    deadlineAtMs,
  };
}

async function assembleGroundedPack(
  args: AssembleGroundedPackInputs,
): Promise<GroundedPackAssembly> {
  const assembly = await assembleGroundedPackEvidence(args);
  const pack = withContextualHintConfidence(assembly.pack, args.plan.anchors, args.nowMs());
  return { ...assembly, pack, selectionObservation: pack.diagnostics?.selection };
}

async function assembleGroundedPackEvidence(
  args: AssembleGroundedPackInputs,
): Promise<GroundedPackAssembly> {
  const { input, deps, plan, nowMs } = args;
  const augmentedRings = filterRejectedExplicitPaths(
    await augmentRingsWithDeterministicAtoms(args),
    input.scope,
    nowMs(),
    args.hasGitMetadata,
  );

  const prepared = await preparePackAssembly(args, augmentedRings);
  const ctx = await prepareGroundedAssembly(args, augmentedRings, prepared);
  if (ctx.cached !== undefined)
    return cachedGroundedAssembly(ctx.cached, args, prepared, augmentedRings);
  const excerptReads = await readKeptExcerpts(
    prepared.keptPaths,
    groundedExcerptInputs(args, augmentedRings, prepared, ctx.documentEvidence),
  );
  const pack = await assemblePackFromReads({
    sourceProgress: args.sourceProgress,
    input,
    plan,
    rings: augmentedRings,
    prepared,
    excerptReads,
    documentEvidence: ctx.documentEvidence,
    cacheIdentity: await excerptBoundCacheIdentity(args, prepared.keptPaths, ctx.cacheIdentity),
    cacheKey: ctx.cacheKey,
    signal: deps.signal,
    assembleOptions: ctx.assembleOptions,
  });
  return {
    pack: withGroundedContextDiagnostics(pack, deps),
    ...groundedAssemblyDetails(prepared, augmentedRings),
    excerptObservation: excerptReads.observation,
    elapsedBudgetBlocked: excerptReads.elapsedBudgetBlocked,
    anchoredWindowCount: excerptReads.anchoredWindowCount,
    readWindowCount: excerptReads.readWindowCount,
  };
}

function groundedAssemblyDetails(
  prepared: PreparedPackAssembly,
  rings: RingRunSummary,
): Omit<GroundedPackAssembly, "pack" | "elapsedBudgetBlocked"> {
  return {
    ...explicitAssemblyDetails(rings),
    selectionObservation: prepared.selection,
    rerankFailure: prepared.rerankFailure,
    rankingObservation: prepared.ordered.rankingObservation,
    reusedEvidenceAtomCount: prepared.reusedEvidenceAtomCount,
    metadataRetention: rings.metadataRetention,
    contextualDefinitionSeedCount: rings.contextualDefinitionSeedCount,
  };
}

function cachedGroundedAssembly(
  pack: ConnectedContextPack,
  args: AssembleGroundedPackInputs,
  prepared: PreparedPackAssembly,
  rings: RingRunSummary,
): GroundedPackAssembly {
  const selected =
    JSON.stringify(pack.diagnostics?.selection) === JSON.stringify(prepared.selection)
      ? pack
      : {
          ...pack,
          diagnostics: { rankedCandidates: [], ...pack.diagnostics, selection: prepared.selection },
        };
  return {
    pack: withGroundedContextDiagnostics(
      withRetrievalSourceDiagnostics(selected, args.sourceProgress, args.nowMs()),
      args.deps,
    ),
    ...groundedAssemblyDetails(prepared, rings),
    elapsedBudgetBlocked: false,
  };
}

function explicitAssemblyDetails(
  rings: RingRunSummary,
): Pick<
  GroundedPackAssembly,
  "explicitObservation" | "explicitSelectionAtomCount" | "referenceObservation"
> {
  return {
    explicitObservation: rings.explicitAdmission?.observation,
    referenceObservation: rings.referenceObservation,
    explicitSelectionAtomCount: rings.atoms.filter(
      (atom) => atom.provenance.tool === "repo.selectedFile",
    ).length,
  };
}

// ─── Public entry ─────────────────────────────────────────────────────────────

interface ConnectedContextCompletionStatus {
  readonly contextualDefinitionSeedCount?: number | undefined;
  readonly semanticFreshness?: GroundedSemanticFreshnessSummary | undefined;
  readonly worktreeStatusDurationMs?: number | undefined;
  readonly worktreeRecency?: WorktreeRecencyResult | undefined;
  readonly recentPathHitCount?: number | undefined;
  readonly selectionObservation?: ContextSelectionDiagnostics | undefined;
  readonly rerankFailure?: unknown;
  readonly explicitObservation?: ExplicitPathObservation | undefined;
  readonly rankingObservation?: RankingSelectionObservation | undefined;
  readonly referenceObservation?: DiagnosticReferenceObservation | undefined;
  readonly explicitSelectionAtomCount?: number | undefined;
  readonly reusedEvidenceAtomCount?: number | undefined;
  readonly sourceDecision?: SourceDecisionObservation | undefined;
  readonly scopeContextObservation?: ScopeContextObservation | undefined;
  readonly excerptObservation?: ExcerptReadObservation | undefined;
  readonly metadataRetention?: MetadataRetentionObservation | undefined;
  readonly decisions?: RingDecisionAudit | undefined;
  readonly excerptReadWindowCount?: number | undefined;
  readonly anchoredExcerptWindowCount?: number | undefined;
  readonly readBudgetBlocked: boolean;
  readonly elapsedBudgetBlocked: boolean;
  readonly workspaceIndexProviderStatus: "not-evaluated" | "available" | "unavailable";
}

interface ConnectedContextExecution {
  readonly output: RetrievalOnlyOutput;
  readonly status: ConnectedContextCompletionStatus;
  readonly structural: StructuralRequestContextPoolDiagnostics;
  readonly workspaceIndex: WorkspaceIndexActivityDiagnostics;
  readonly workspaceIo: WorkspaceIoActivityDiagnostics;
}

interface ConnectedContextActivity {
  readonly sink?: ServerLogSink;
  readonly symbolReadFailure: SymbolReadFailureObserver;
  readonly metadataUnavailable: MetadataFailureObserver;
  readonly clarification: (plan: ExplorationPlan) => void;
  readonly elapsedMs: () => number;
  readonly started: () => void;
  readonly completed: (execution: ConnectedContextExecution) => void;
  readonly failed: (error: unknown, progress: ConnectedContextProgress) => void;
}

type ConnectedContextPhase =
  | "request-validation"
  | "planning"
  | "workspace-admission"
  | "budget-evaluation"
  | "workspace-detection"
  | "ring-retrieval"
  | "pack-assembly"
  | "empty-pack-assembly"
  | "directory-cleanup";

interface ConnectedContextProgress {
  semanticFreshness?: RepositorySemanticFreshnessObservation[] | undefined;
  plan?: ExplorationPlan | undefined;
  sourceDecision?: SourceDecisionObservation | undefined;
  scopeContextObservation?: ScopeContextObservation | undefined;
  phase: ConnectedContextPhase;
  plannedRingCount: number;
  structuralContexts?: StructuralRequestContextPool | undefined;
  workspaceIndexActivity?: WorkspaceIndexActivity | undefined;
  workspaceIoActivity?: WorkspaceIoActivity | undefined;
}

interface ConnectedContextRuntime {
  readonly fs: WorkspaceFs;
  readonly workspaceRoot: string;
  readonly detect: (root: string, fs: WorkspaceFs) => WorkspaceInfo;
  readonly nowMs: () => number;
  readonly activity: ConnectedContextActivity;
  readonly progress: ConnectedContextProgress;
  readonly workspaceIoActivity: WorkspaceIoActivity;
  readonly requestStartedAtMs: number;
  readonly rejectedExplicitPaths: Set<string>;
}

const EMPTY_STRUCTURAL_DIAGNOSTICS: StructuralRequestContextPoolDiagnostics = {
  contextCount: 0,
  candidateInventoryBuildCount: 0,
  candidateFileCount: 0,
  candidateDirectoryCount: 0,
  codeIndexBuildCount: 0,
  codeIndexSourceBudgetReachedCount: 0,
  symbolGraphBuildCount: 0,
  importGraphBuildCount: 0,
  endpointGraphBuildCount: 0,
  fileSearchCount: 0,
  textSearchCount: 0,
};

const NOT_EVALUATED_WORKSPACE_INDEX_DIAGNOSTICS = workspaceIndexActivityDiagnostics(
  "not-evaluated",
  emptyWorkspaceIndexActivityCounters(),
);

// `elapsedBudgetBlocked` is reported by the assembly that observed it, never hardcoded (#3347 P1):
// a live retrieval whose excerpt reads were stopped by the absolute deadline reached this status
// claiming an unblocked elapsed budget, contradicting the elapsed-budget marker on its own pack.
function liveRetrievalCompletion(
  workspaceIndexProviderStatus: WorkspaceIndexProviderStatus,
  assembled: GroundedPackAssembly,
  decisions: RingDecisionAudit | undefined,
): ConnectedContextCompletionStatus {
  return {
    explicitObservation: assembled.explicitObservation,
    selectionObservation: assembled.selectionObservation,
    rerankFailure: assembled.rerankFailure,
    rankingObservation: assembled.rankingObservation,
    referenceObservation: assembled.referenceObservation,
    explicitSelectionAtomCount: assembled.explicitSelectionAtomCount,
    anchoredExcerptWindowCount: assembled.anchoredWindowCount,
    excerptReadWindowCount: assembled.readWindowCount,
    excerptObservation: assembled.excerptObservation,
    metadataRetention: assembled.metadataRetention,
    contextualDefinitionSeedCount: assembled.contextualDefinitionSeedCount,
    reusedEvidenceAtomCount: assembled.reusedEvidenceAtomCount,
    decisions,
    readBudgetBlocked: assembled.excerptObservation?.readBudgetBlocked ?? false,
    elapsedBudgetBlocked: assembled.elapsedBudgetBlocked,
    workspaceIndexProviderStatus,
  };
}

function stoppedRetrievalCompletion(
  readBudgetBlocked: boolean,
  elapsedBudgetBlocked: boolean,
  rings: readonly RetrievalRing[],
): ConnectedContextCompletionStatus {
  return {
    decisions: newRingDecisions(rings),
    readBudgetBlocked,
    elapsedBudgetBlocked,
    workspaceIndexProviderStatus: "not-evaluated",
  };
}

type ActivityScopeKind = "workspace-root" | "directory" | "files" | "invalid";
type ActivityQueryKind = RetrievalQuery["kind"] | "invalid";
type ActivityNumber = number | "invalid";
type ActivityBoolean = boolean | "invalid";

interface ConnectedContextActivityIdentity {
  readonly scopeKind: ActivityScopeKind;
  readonly relativePathCount: number;
  readonly explicitConnection: boolean;
  readonly scopeIdentitySha256: string;
  readonly queryKind: ActivityQueryKind;
  readonly queryIdentitySha256: string;
  readonly caseSensitive: ActivityBoolean;
  readonly maxResults: ActivityNumber;
  readonly searchCallsMax: ActivityNumber;
  readonly filesReadMax: ActivityNumber | null;
  readonly excerptBytesMax: ActivityNumber;
  readonly modelInputTokensMax: ActivityNumber;
  readonly modelOutputTokensMax: ActivityNumber;
  readonly elapsedMsMax: ActivityNumber | null;
  readonly rerankCallsMax: ActivityNumber;
}

interface ConnectedContextCommonActivityFields {
  readonly scopeKind: ActivityScopeKind;
  readonly relativePathCount: number;
  readonly explicitConnection: boolean;
  readonly scopeIdentitySha256: string;
  readonly queryKind: ActivityQueryKind;
  readonly queryIdentitySha256: string;
  readonly inputStatus: "valid" | "invalid";
  readonly caseSensitive?: boolean;
  readonly maxResults?: number;
  readonly searchCallsMax?: number;
  readonly filesReadMax?: number;
  readonly filesReadBounded: boolean;
  readonly excerptBytesMax?: number;
  readonly modelInputTokensMax?: number;
  readonly modelOutputTokensMax?: number;
  readonly elapsedMsMax?: number;
  readonly elapsedMsBounded: boolean;
  readonly rerankCallsMax?: number;
  readonly completeness: "complete";
  readonly loss: "none";
}

function activityProperty(record: Readonly<Record<string, unknown>>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function activityString(record: Readonly<Record<string, unknown>>, key: string): string {
  const value = activityProperty(record, key);
  return typeof value === "string" ? value : "";
}

function activityNumber(record: Readonly<Record<string, unknown>>, key: string): ActivityNumber {
  const value = activityProperty(record, key);
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : "invalid";
}

function activityBoolean(record: Readonly<Record<string, unknown>>, key: string): ActivityBoolean {
  const value = activityProperty(record, key);
  return typeof value === "boolean" ? value : "invalid";
}

function activityScopeKind(value: unknown): ActivityScopeKind {
  return value === "workspace-root" || value === "directory" || value === "files"
    ? value
    : "invalid";
}

function activityQueryKind(value: unknown): ActivityQueryKind {
  return value === "natural-language" ||
    value === "exact-symbol" ||
    value === "file-pattern" ||
    value === "regex"
    ? value
    : "invalid";
}

function activityRelativePaths(scope: Readonly<Record<string, unknown>>): readonly string[] {
  const value = activityProperty(scope, "relativePaths");
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function connectedContextActivityDigest(domain: string, parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of [domain, ...parts]) {
    hash.update(`${String(part.length)}:${part}`);
  }
  return hash.digest("hex");
}

function activityBudget(
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const value = activityProperty(input, "budget");
  if (value === undefined) return { ...DEFAULT_EXPLORATION_BUDGET };
  return isRecord(value) ? value : {};
}

function queryActivityIdentity(
  input: Readonly<Record<string, unknown>>,
): Pick<
  ConnectedContextActivityIdentity,
  "queryKind" | "queryIdentitySha256" | "caseSensitive" | "maxResults"
> {
  const value = activityProperty(input, "query");
  const query = isRecord(value) ? value : {};
  const queryKind = activityQueryKind(activityProperty(query, "kind"));
  const caseSensitive = activityBoolean(query, "caseSensitive");
  const maxResults = activityNumber(query, "maxResults");
  return {
    queryKind,
    caseSensitive,
    maxResults,
    queryIdentitySha256: connectedContextActivityDigest("keiko.connected-context.query.v1", [
      queryKind,
      activityString(query, "text"),
      String(caseSensitive),
      String(maxResults),
    ]),
  };
}

function budgetActivityIdentity(
  input: Readonly<Record<string, unknown>>,
): Pick<
  ConnectedContextActivityIdentity,
  | "searchCallsMax"
  | "filesReadMax"
  | "excerptBytesMax"
  | "modelInputTokensMax"
  | "modelOutputTokensMax"
  | "elapsedMsMax"
  | "rerankCallsMax"
> {
  const budget = activityBudget(input);
  return {
    searchCallsMax: activityNumber(budget, "searchCallsMax"),
    filesReadMax:
      activityProperty(budget, "filesReadMax") === null
        ? null
        : activityNumber(budget, "filesReadMax"),
    excerptBytesMax: activityNumber(budget, "excerptBytesMax"),
    modelInputTokensMax: activityNumber(budget, "modelInputTokensMax"),
    modelOutputTokensMax: activityNumber(budget, "modelOutputTokensMax"),
    elapsedMsMax:
      activityProperty(budget, "elapsedMsMax") === null
        ? null
        : activityNumber(budget, "elapsedMsMax"),
    rerankCallsMax: activityNumber(budget, "rerankCallsMax"),
  };
}

function connectedContextActivityIdentity(
  input: OrchestratorInput,
): ConnectedContextActivityIdentity {
  const inputRecord = isRecord(input) ? input : {};
  const scopeValue = activityProperty(inputRecord, "scope");
  const scope = isRecord(scopeValue) ? scopeValue : {};
  const scopeKind = activityScopeKind(activityProperty(scope, "kind"));
  const relativePaths = activityRelativePaths(scope);
  const explicitConnection = activityProperty(scope, "explicitConnection") === true;
  const digest = connectedContextActivityDigest("keiko.connected-context.scope.v2", [
    activityString(scope, "scopeId"),
    activityString(inputRecord, "workspaceRoot"),
    scopeKind,
    String(explicitConnection),
    ...relativePaths,
  ]);
  return {
    scopeKind,
    relativePathCount: relativePaths.length,
    explicitConnection,
    scopeIdentitySha256: digest,
    ...queryActivityIdentity(inputRecord),
    ...budgetActivityIdentity(inputRecord),
  };
}

function validActivityNumber(value: ActivityNumber | null): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function connectedContextInputStatus(
  identity: ConnectedContextActivityIdentity,
): "valid" | "invalid" {
  const values: readonly (
    ActivityNumber | ActivityBoolean | ActivityScopeKind | ActivityQueryKind | null
  )[] = [
    identity.scopeKind,
    identity.queryKind,
    identity.caseSensitive,
    identity.maxResults,
    identity.searchCallsMax,
    identity.filesReadMax,
    identity.excerptBytesMax,
    identity.modelInputTokensMax,
    identity.modelOutputTokensMax,
    identity.elapsedMsMax,
    identity.rerankCallsMax,
  ];
  return values.includes("invalid") ? "invalid" : "valid";
}

function commonActivityExtra(
  identity: ConnectedContextActivityIdentity,
): ConnectedContextCommonActivityFields {
  const maxResults = validActivityNumber(identity.maxResults);
  const searchCallsMax = validActivityNumber(identity.searchCallsMax);
  const filesReadMax = validActivityNumber(identity.filesReadMax);
  const excerptBytesMax = validActivityNumber(identity.excerptBytesMax);
  const modelInputTokensMax = validActivityNumber(identity.modelInputTokensMax);
  const modelOutputTokensMax = validActivityNumber(identity.modelOutputTokensMax);
  const elapsedMsMax = validActivityNumber(identity.elapsedMsMax);
  const rerankCallsMax = validActivityNumber(identity.rerankCallsMax);
  return {
    scopeKind: identity.scopeKind,
    relativePathCount: identity.relativePathCount,
    explicitConnection: identity.explicitConnection,
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryKind: identity.queryKind,
    queryIdentitySha256: identity.queryIdentitySha256,
    inputStatus: connectedContextInputStatus(identity),
    ...(identity.caseSensitive === "invalid" ? {} : { caseSensitive: identity.caseSensitive }),
    ...(maxResults === undefined ? {} : { maxResults }),
    ...(searchCallsMax === undefined ? {} : { searchCallsMax }),
    ...(filesReadMax === undefined ? {} : { filesReadMax }),
    filesReadBounded: filesReadMax !== undefined,
    ...(excerptBytesMax === undefined ? {} : { excerptBytesMax }),
    ...(modelInputTokensMax === undefined ? {} : { modelInputTokensMax }),
    ...(modelOutputTokensMax === undefined ? {} : { modelOutputTokensMax }),
    ...(elapsedMsMax === undefined ? {} : { elapsedMsMax }),
    elapsedMsBounded: elapsedMsMax !== undefined,
    ...(rerankCallsMax === undefined ? {} : { rerankCallsMax }),
    completeness: "complete",
    loss: "none",
  };
}

function uncertaintyActivityExtra(
  markers: readonly UncertaintyMarker[],
): Readonly<Record<string, number>> {
  const counts: Record<UncertaintyMarkerKind, number> = {
    "no-evidence": 0,
    "stale-evidence": 0,
    "scope-incomplete": 0,
    "budget-clipped": 0,
    "tool-unavailable": 0,
    "low-confidence": 0,
    "low-confidence-selection": 0,
    "unsupported-citation": 0,
    "uncited-answer": 0,
    "uncited-memory-context": 0,
    "incomplete-answer": 0,
    "unsupported-claim": 0,
    "entailment-unavailable": 0,
  };
  for (const marker of markers) counts[marker.kind] += 1;
  return {
    scopeIncompleteUncertaintyCount: counts["scope-incomplete"],
    budgetClippedUncertaintyCount: counts["budget-clipped"],
    toolUnavailableUncertaintyCount: counts["tool-unavailable"],
    unsupportedClaimUncertaintyCount: counts["unsupported-claim"],
    entailmentUnavailableUncertaintyCount: counts["entailment-unavailable"],
  };
}

type ConnectedContextCompletedActivityFields = ActivityLogFields<
  typeof SEARCH_CONNECTED_CONTEXT_COMPLETED_OPERATION
>;
type ConnectedContextCompletionDetailsActivityFields = ActivityLogFields<
  typeof SEARCH_CONNECTED_CONTEXT_COMPLETION_DETAILS_OPERATION
>;
type ConnectedContextSourceDetailsActivityFields = ActivityLogFields<
  typeof SEARCH_CONNECTED_CONTEXT_SOURCE_DETAILS_OPERATION
>;
type ConnectedContextFailedActivityFields = ActivityLogFields<
  typeof SEARCH_CONNECTED_CONTEXT_FAILED_OPERATION
>;
type FailedStructuralFields = Pick<
  ConnectedContextFailedActivityFields,
  | "structuralContextCount"
  | "structuralCandidateInventoryBuildCount"
  | "structuralCandidateFileCount"
  | "structuralCandidateDirectoryCount"
  | "structuralCodeIndexBuildCount"
  | "structuralSymbolGraphBuildCount"
  | "structuralImportGraphBuildCount"
  | "structuralEndpointGraphBuildCount"
  | "structuralFileSearchCount"
  | "structuralTextSearchCount"
>;
type FailedIndexFields = Pick<
  ConnectedContextFailedActivityFields,
  | "indexProviderStatus"
  | "indexSearchMode"
  | "indexLoadStatus"
  | "indexSaveStatus"
  | "indexIndexedRecords"
  | "indexReusedRecords"
  | "indexStaleRecords"
  | "indexSearchCount"
  | "indexReportCount"
  | "indexFallbackSearchCount"
  | "indexBypassedSearchCount"
  | "indexLoadFailures"
  | "indexSaveFailures"
>;
type FailedWorkspaceIoFields = Pick<
  ConnectedContextFailedActivityFields,
  | "workspaceIoReadDirCalls"
  | "workspaceIoReadDirEntries"
  | "workspaceIoStatCalls"
  | "workspaceIoRealPathCalls"
  | "workspaceIoExistsCalls"
  | "workspaceIoContentReadCalls"
  | "workspaceIoContentReadBytes"
>;

function coverageActivityExtra(
  pack: ConnectedContextPack,
): Partial<ConnectedContextCompletedActivityFields> {
  const coverage = pack.diagnostics?.coverage;
  if (coverage === undefined) {
    return { coverageStatus: "not-reported", coverageReasons: [] };
  }
  return {
    coverageStatus: coverage.incomplete ? "incomplete" : "complete",
    coverageReasons: coverage.reasons,
    coverageFilesDiscovered: coverage.filesDiscovered,
    coverageFilesScanned: coverage.filesScanned,
    coverageFilesSkipped: coverage.filesSkipped,
    coverageDepthPruned: coverage.depthPrunedByDiscovery,
    coverageMaxFilesPruned: coverage.maxFilesPrunedByDiscovery,
  };
}

function structuralActivityExtra(
  structural: StructuralRequestContextPoolDiagnostics,
): FailedStructuralFields & Partial<ConnectedContextCompletionDetailsActivityFields> {
  return {
    structuralContextCount: structural.contextCount,
    structuralCandidateInventoryBuildCount: structural.candidateInventoryBuildCount,
    structuralCandidateFileCount: structural.candidateFileCount,
    structuralCandidateDirectoryCount: structural.candidateDirectoryCount,
    structuralCodeIndexBuildCount: structural.codeIndexBuildCount,
    structuralSymbolGraphBuildCount: structural.symbolGraphBuildCount,
    structuralImportGraphBuildCount: structural.importGraphBuildCount,
    structuralEndpointGraphBuildCount: structural.endpointGraphBuildCount,
    structuralFileSearchCount: structural.fileSearchCount,
    structuralTextSearchCount: structural.textSearchCount,
  };
}

function workspaceIndexActivityExtra(
  index: WorkspaceIndexActivityDiagnostics,
): FailedIndexFields & Partial<ConnectedContextCompletionDetailsActivityFields> {
  return {
    indexProviderStatus: index.providerStatus,
    indexSearchMode: index.searchMode,
    indexLoadStatus: index.loadStatus,
    indexSaveStatus: index.saveStatus,
    indexIndexedRecords: index.indexedRecords,
    indexReusedRecords: index.reusedRecords,
    indexStaleRecords: index.staleRecords,
    indexSearchCount: index.searchCount,
    indexReportCount: index.reportCount,
    indexFallbackSearchCount: index.fallbackSearchCount,
    indexBypassedSearchCount: index.bypassedSearchCount,
    indexLoadFailures: index.loadFailures,
    indexSaveFailures: index.saveFailures,
  };
}

function workspaceIoActivityExtra(
  io: WorkspaceIoActivityDiagnostics,
): FailedWorkspaceIoFields & Partial<ConnectedContextCompletionDetailsActivityFields> {
  return {
    workspaceIoReadDirCalls: io.readDirCalls,
    workspaceIoReadDirEntries: io.readDirEntries,
    workspaceIoStatCalls: io.statCalls,
    workspaceIoRealPathCalls: io.realPathCalls,
    workspaceIoExistsCalls: io.existsCalls,
    workspaceIoContentReadCalls: io.contentReadCalls,
    workspaceIoContentReadBytes: io.contentReadBytes,
  };
}

function contextObservationActivityExtra(
  pack: ConnectedContextPack,
): Partial<ConnectedContextCompletedActivityFields> {
  const profile = pack.diagnostics?.contextBudget?.profile;
  if (profile === undefined) return {};
  const observed = deriveGroundedContextAssembly(pack, profile);
  return {
    contextSelectedExcerptCount: observed.lanes.reduce((sum, lane) => sum + lane.includedItems, 0),
    contextSelectedExcerptEstimatedTokens: observed.totalEstimatedTokens,
    contextBudgetPressure: observed.budgetPressure,
    contextRecencyLayoutApplied: observed.orderedForRecency,
  };
}

function retrievalLossActivityExtra(
  status: ConnectedContextCompletionStatus,
): Partial<ConnectedContextCompletionDetailsActivityFields> {
  const { excerptObservation: excerpt } = status;
  return {
    ...scopeContextActivityExtra(status.scopeContextObservation),
    ...(excerpt === undefined
      ? {}
      : {
          excerptOmittedRangeCount: excerpt.omittedRangeCount,
          excerptTruncatedWindowCount: excerpt.truncatedWindowCount,
          excerptUnreadFileCount: excerpt.unreadFileCount,
          excerptStopReasons: excerpt.stopReasons,
          ...(excerpt.plannedQueryFacetCount === undefined
            ? {}
            : {
                excerptServedQueryFacetCount: excerpt.servedQueryFacetCount ?? 0,
              }),
        }),
  };
}

function metadataRetentionActivityExtra(
  status: ConnectedContextCompletionStatus,
): Partial<ConnectedContextSourceDetailsActivityFields> {
  const { metadataRetention: metadata } = status;
  return {
    ...(metadata === undefined
      ? {}
      : {
          metadataObservedCount: metadata.observedCount,
          metadataRetainedCount: metadata.retainedCount,
          metadataDiscardedCount: metadata.discardedCount,
          metadataOmittedDetailCount: metadata.omittedDetailCount,
        }),
  };
}

function scopeContextActivityExtra(
  observation: ScopeContextObservation | undefined,
): Readonly<Record<string, unknown>> {
  return observation === undefined
    ? {}
    : {
        scopeContextState: observation.state,
        scopeContextObservedFileCount: observation.observedFileCount,
        scopeContextRetainedFileCount: observation.retainedFileCount,
        scopeContextChargedBytes: observation.chargedBytes,
        scopeContextCapacityBytes: observation.capacityBytes,
      };
}

function completionActivityExtra(
  identity: ConnectedContextActivityIdentity,
  execution: ConnectedContextExecution,
): ConnectedContextCompletedActivityFields {
  const { pack, plan } = execution.output;
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    activityDetailStatus: "complete",
    plannedRingCount: plan.rings.length,
    retrievalIntent: plan.retrievalIntent,
    ...(plan.targetDecision === undefined
      ? {}
      : {
          retrievalTargetDecision: plan.targetDecision.kind,
          retrievalTargetCount: plan.targetDecision.targets.length,
        }),
    retrievalAnchorCount: plan.anchors.length,
    ...completedRingDecisions(execution.status.decisions),
    usageSearchCalls: pack.usage.searchCalls,
    usageFilesRead: pack.usage.filesRead,
    usageExcerptBytes: pack.usage.excerptBytes,
    excerptAnchoredWindowCount: execution.status.anchoredExcerptWindowCount ?? 0,
    excerptReadWindowCount: execution.status.excerptReadWindowCount ?? 0,
    usageModelInputTokens: pack.usage.modelInputTokens,
    usageModelOutputTokens: pack.usage.modelOutputTokens,
    usageElapsedMs: pack.usage.elapsedMs,
    usageRerankCalls: pack.usage.rerankCalls,
    selectedFileCount: pack.files.length,
    scopeContextSelectedFileCount: pack.files.filter((file) =>
      file.excerpts.some(
        (excerpt) =>
          excerpt.atom.provenance.kind === "file-listing" &&
          excerpt.atom.provenance.tool === "repo.findFiles" &&
          excerpt.atom.lineRange !== undefined,
      ),
    ).length,
    ...contextObservationActivityExtra(pack),
    omittedCount: connectedContextOmittedCount(pack),
    uncertaintyCount: pack.uncertainty.length,
    ...uncertaintyActivityExtra(pack.uncertainty),
    ...coverageActivityExtra(pack),
    retrievalReadBudgetBlocked: execution.status.readBudgetBlocked,
    retrievalElapsedBudgetBlocked: execution.status.elapsedBudgetBlocked,
    retrievalWorkspaceIndexProviderStatus: execution.status.workspaceIndexProviderStatus,
    completeness: "complete",
    loss: "none",
  };
}

function completedRingDecisions(
  decisions: RingDecisionAudit | undefined,
): Partial<Omit<RingDecisionAudit, "augmentationSkipReason">> {
  const { augmentationSkipReason, ...completed } = decisions ?? {};
  return completed;
}

function omissionTotalsActivityExtra(
  pack: ConnectedContextPack,
): Partial<ConnectedContextSourceDetailsActivityFields> {
  const counts = connectedContextOmittedCounts(pack);
  return {
    omittedDetailRetainedCount: pack.omitted.length,
    omittedDetailsClipped: connectedContextOmittedCount(pack) > pack.omitted.length,
    omittedOutsideScopeCount: counts["outside-scope"],
    omittedBinaryCount: counts.binary,
    omittedGeneratedCount: counts.generated,
    omittedIgnoredCount: counts.ignored,
    omittedSizeExceededCount: counts["size-exceeded"],
    omittedNearDuplicateCount: counts["near-duplicate"],
    omittedLowRelevanceCount: counts["low-relevance"],
    omittedRedactedOnlyCount: counts["redacted-only"],
    omittedBudgetExhaustedCount: counts["budget-exhausted"],
    omittedToolUnavailableCount: counts["tool-unavailable"],
    omittedUnsupportedFormatCount: counts["unsupported-format"],
    omittedNoTextLayerCount: counts["no-text-layer"],
    omittedMalformedDocumentCount: counts["malformed-document"],
    omittedEncryptedDocumentCount: counts["encrypted-document"],
  };
}

function completionDetailsActivityExtra(
  identity: ConnectedContextActivityIdentity,
  execution: ConnectedContextExecution,
): ConnectedContextCompletionDetailsActivityFields {
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    activityDetailStatus: "complete",
    ...(execution.status.decisions?.augmentationSkipReason === undefined
      ? {}
      : { augmentationSkipReason: execution.status.decisions.augmentationSkipReason }),
    ...(execution.status.metadataRetention === undefined
      ? {}
      : { metadataRetentionLimit: execution.status.metadataRetention.limit }),
    searchCitationDirectiveClauseCount: execution.workspaceIndex.citationDirectiveClauseCount,
    ...retrievalLossActivityExtra(execution.status),
    ...structuralActivityExtra(execution.structural),
    ...workspaceIndexActivityExtra(execution.workspaceIndex),
    ...workspaceIoActivityExtra(execution.workspaceIo),
    completeness: "complete",
    loss: "none",
  };
}

function sourceReferenceActivityExtra(
  observation: DiagnosticReferenceObservation | undefined,
): Pick<
  ConnectedContextSourceDetailsActivityFields,
  | "stackTraceDetected"
  | "stackTraceInScopeFrameCount"
  | "stackTraceAdmittedPathCount"
  | "testSourcePairCount"
  | "referenceChannelCount"
  | "metadataInjectionReason"
> {
  if (observation === undefined) return {};
  const {
    stackTraceFrameCount,
    stackTraceExternalFrameCount,
    continuityReferentSource,
    continuityReferentCount,
    continuityAdmittedCount,
    continuityRejectedCount,
    ...fields
  } = observation;
  return fields;
}

function sourceDecisionActivityExtra(
  observation: SourceDecisionObservation,
): Omit<SourceDecisionObservation, "sourceDescriptorPathCount" | "namedDirectoryFocus"> {
  const { sourceDescriptorPathCount, namedDirectoryFocus, ...source } = observation;
  return source;
}

function sourceDetailsActivityExtra(
  identity: ConnectedContextActivityIdentity,
  execution: ConnectedContextExecution,
  correlationId: string,
): ConnectedContextSourceDetailsActivityFields {
  const shared = {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    completeness: "complete" as const,
    loss: "none" as const,
  };
  try {
    return {
      ...shared,
      activityDetailStatus: "complete",
      directEvidenceLookup: execution.output.plan.directEvidenceLookup,
      explicitSelectionAtomCount: execution.status.explicitSelectionAtomCount ?? 0,
      ...execution.status.explicitObservation,
      ...sourceReferenceActivityExtra(execution.status.referenceObservation),
      reusedEvidenceAtomCount: execution.status.reusedEvidenceAtomCount ?? 0,
      unrepresentablePathCount:
        execution.output.pack.diagnostics?.coverage?.unrepresentablePathsByDiscovery ?? 0,
      ...sourceDecisionActivityExtra(
        execution.status.sourceDecision ?? emptySourceDecision("not-evaluated"),
      ),
      ...metadataRetentionActivityExtra(execution.status),
      ...omissionTotalsActivityExtra(execution.output.pack),
    };
  } catch (error) {
    reportServerLogFailure(error, { op: "search.connected-context.source-details", correlationId });
    return { ...shared, activityDetailStatus: "unavailable" };
  }
}

function originalSearchFailure(error: unknown): unknown {
  if (contentFreeErrorClass(error) !== "AggregateError") return error;
  const primary = safeProperty(error, "cause");
  return isRecord(primary) ? (activityProperty(primary, "cause") ?? primary) : primary;
}

function aggregateSearchFailureDetails(
  error: unknown,
): Pick<
  ConnectedContextFailedActivityFields,
  "secondaryFailureCount" | "secondaryFailureKinds" | "primaryFailureScopeDigest"
> {
  if (contentFreeErrorClass(error) !== "AggregateError") return {};
  const candidates = safeProperty(error, "errors");
  if (!Array.isArray(candidates)) return {};
  const failures: readonly unknown[] = candidates;
  const primary = safeProperty(error, "cause");
  const path = isRecord(primary) ? activityProperty(primary, "requestedPath") : undefined;
  const kinds = failures
    .slice(0, 16)
    .filter((failure) => failure !== primary)
    .map((failure) => {
      const cause = isRecord(failure) ? activityProperty(failure, "cause") : undefined;
      return contentFreeErrorClass(cause ?? failure);
    });
  return {
    secondaryFailureCount: failures.length - Number(failures.includes(primary)),
    secondaryFailureKinds: [...new Set(kinds)].sort(compareStrings),
    ...(typeof path !== "string"
      ? {}
      : {
          primaryFailureScopeDigest: createHash("sha256").update(path).digest("hex"),
        }),
  };
}

function pendingDirectoryCleanupCount(progress: ConnectedContextProgress): number {
  return progress.workspaceIoActivity?.pendingCleanupCount() ?? 0;
}

function failureActivityExtra(
  identity: ConnectedContextActivityIdentity,
  error: unknown,
  progress: ConnectedContextProgress,
  cancelled: boolean,
): ConnectedContextFailedActivityFields {
  const frames = keikoStackFrames(originalSearchFailure(error));
  const chain = causeChain(error);
  const structural = progress.structuralContexts?.diagnostics() ?? EMPTY_STRUCTURAL_DIAGNOSTICS;
  const index =
    progress.workspaceIndexActivity?.diagnostics() ?? NOT_EVALUATED_WORKSPACE_INDEX_DIAGNOSTICS;
  const io = progress.workspaceIoActivity?.diagnostics() ?? emptyWorkspaceIoActivityDiagnostics();
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    activityDetailStatus: "complete",
    outcome: cancelled ? "cancelled" : "failed",
    failureKind: connectedContextFailureKind(error),
    retrievalPhase: progress.phase,
    plannedRingCount: progress.plannedRingCount,
    ...structuralActivityExtra(structural),
    ...workspaceIndexActivityExtra(index),
    ...workspaceIoActivityExtra(io),
    ...aggregateSearchFailureDetails(error),
    directoryCleanupPendingCount: pendingDirectoryCleanupCount(progress),
    ...(frames.length === 0 ? {} : { frames }),
    ...(chain.length === 0 ? {} : { causeChain: chain }),
    completeness: "complete",
    loss: "none",
  };
}

function safeConnectedContextErrorKind(error: unknown): ActivityLogErrorKind {
  const value = connectedContextFailureKind(error);
  if (value === ERROR_CODES.CANCELLED) return "cancelled";
  return activityLogErrorKindOr(value, "internal");
}

function connectedContextFailureKind(error: unknown): string {
  try {
    return classifyErrorKind(errorKindOf(error)) ?? "unknown";
  } catch {
    return "unknown";
  }
}

function isConnectedContextCancellation(error: unknown, errorKind: ActivityLogErrorKind): boolean {
  try {
    if (error instanceof CancelledError) return true;
  } catch {
    // A hostile getPrototypeOf trap cannot be allowed to replace the original retrieval failure.
  }
  return errorKind === "cancelled";
}

function unavailableFailureActivityExtra(
  identity: ConnectedContextActivityIdentity,
  progress: ConnectedContextProgress,
  cancelled: boolean,
): ConnectedContextFailedActivityFields {
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    activityDetailStatus: "unavailable",
    outcome: cancelled ? "cancelled" : "failed",
    retrievalPhase: progress.phase,
    plannedRingCount: progress.plannedRingCount,
    ...structuralActivityExtra(EMPTY_STRUCTURAL_DIAGNOSTICS),
    ...workspaceIndexActivityExtra(NOT_EVALUATED_WORKSPACE_INDEX_DIAGNOSTICS),
    ...workspaceIoActivityExtra(emptyWorkspaceIoActivityDiagnostics()),
    completeness: "partial",
    loss: "none",
  };
}

function unavailableCompletionActivityExtra(
  identity: ConnectedContextActivityIdentity,
): ConnectedContextCompletedActivityFields {
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    activityDetailStatus: "unavailable",
    completeness: "complete",
    loss: "none",
  };
}

function unavailableCompletionDetailsActivityExtra(
  identity: ConnectedContextActivityIdentity,
  workspaceIo: WorkspaceIoActivityDiagnostics,
): ConnectedContextCompletionDetailsActivityFields {
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    activityDetailStatus: "unavailable",
    ...workspaceIoActivityExtra(workspaceIo),
    completeness: "complete",
    loss: "none",
  };
}

function safeCompletionActivityExtra(
  identity: ConnectedContextActivityIdentity,
  execution: ConnectedContextExecution,
  correlationId: string,
): ConnectedContextCompletedActivityFields {
  try {
    return completionActivityExtra(identity, execution);
  } catch (error) {
    reportServerLogFailure(error, { op: "search.connected-context.completed", correlationId });
    return unavailableCompletionActivityExtra(identity);
  }
}

function safeCompletionDetailsActivityExtra(
  identity: ConnectedContextActivityIdentity,
  execution: ConnectedContextExecution,
  correlationId: string,
): ConnectedContextCompletionDetailsActivityFields {
  try {
    return completionDetailsActivityExtra(identity, execution);
  } catch (error) {
    reportServerLogFailure(error, {
      op: "search.connected-context.completion-details",
      correlationId,
    });
    return unavailableCompletionDetailsActivityExtra(identity, execution.workspaceIo);
  }
}

function safeFailureActivityExtra(
  identity: ConnectedContextActivityIdentity,
  error: unknown,
  progress: ConnectedContextProgress,
  cancelled: boolean,
  correlationId: string,
): ConnectedContextFailedActivityFields {
  try {
    return failureActivityExtra(identity, error, progress, cancelled);
  } catch (projectionError) {
    reportServerLogFailure(projectionError, {
      op: "search.connected-context.failed",
      correlationId,
    });
    return unavailableFailureActivityExtra(identity, progress, cancelled);
  }
}

function selectionQualityActivityExtra(
  status: ConnectedContextCompletionStatus,
): Partial<ActivityLogFields<typeof SEARCH_CONNECTED_CONTEXT_SELECTION_DETAILS_OPERATION>> {
  const selection = status.selectionObservation;
  if (selection === undefined) return {};
  const { reranker, ...observation } = selection;
  const frames = status.rerankFailure === undefined ? [] : keikoStackFrames(status.rerankFailure);
  const chain = status.rerankFailure === undefined ? [] : causeChain(status.rerankFailure);
  return {
    ...observation,
    ...(reranker === undefined
      ? {}
      : {
          rerankerCandidateCount: reranker.candidateCount,
          rerankerDocumentCount: reranker.documentCount,
        }),
    ...(status.rerankFailure === undefined
      ? {}
      : { failureKind: connectedContextFailureKind(status.rerankFailure) }),
    ...(frames.length === 0 ? {} : { frames }),
    ...(chain.length === 0 ? {} : { causeChain: chain }),
  };
}

function selectionDetailsActivityExtra(
  identity: ConnectedContextActivityIdentity,
  status: ConnectedContextCompletionStatus,
): ActivityLogFields<typeof SEARCH_CONNECTED_CONTEXT_SELECTION_DETAILS_OPERATION> {
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    ...(status.contextualDefinitionSeedCount === undefined
      ? {}
      : { contextualDefinitionSeedCount: status.contextualDefinitionSeedCount }),
    ...status.rankingObservation,
    ...worktreeActivityExtra(status),
    ...status.semanticFreshness,
    ...selectionQualityActivityExtra(status),
    ...excerptSchedulingActivityExtra(status.excerptObservation),
    ...(status.referenceObservation === undefined
      ? {}
      : {
          stackTraceFrameCount: status.referenceObservation.stackTraceFrameCount,
          stackTraceExternalFrameCount: status.referenceObservation.stackTraceExternalFrameCount,
          continuityReferentSource: status.referenceObservation.continuityReferentSource,
          continuityReferentCount: status.referenceObservation.continuityReferentCount,
          continuityAdmittedCount: status.referenceObservation.continuityAdmittedCount,
          continuityRejectedCount: status.referenceObservation.continuityRejectedCount,
        }),
    completeness: "complete",
    loss: "none",
  };
}

function excerptSchedulingActivityExtra(
  observation: ExcerptReadObservation | undefined,
): Partial<ActivityLogFields<typeof SEARCH_CONNECTED_CONTEXT_SELECTION_DETAILS_OPERATION>> {
  if (observation === undefined) return {};
  return {
    requestedStaticCallCycleCount: observation.requestedStaticCallCycleCount ?? 0,
    plannedStaticCallCycleCount: observation.plannedStaticCallCycleCount ?? 0,
    ...(observation.ordinaryRangeCount === undefined
      ? {}
      : {
          excerptOrdinaryRangeCount: observation.ordinaryRangeCount,
          excerptOrdinaryServedRangeCount: observation.ordinaryServedRangeCount ?? 0,
          excerptDeferredDefinitionRangeCount: observation.deferredDefinitionRangeCount ?? 0,
        }),
  };
}

function discoveryChurnActivityExtra(
  coverage: ContextCoverageDiagnostics | undefined,
): Partial<Record<keyof typeof DISCOVERY_CHURN_ACTIVITY_FIELDS, number>> {
  if (coverage === undefined) return {};
  return {
    discoveryUnavailableEntryCount: coverage.unavailableEntriesByDiscovery ?? 0,
    discoveryVanishedEntryCount: coverage.vanishedEntriesByDiscovery ?? 0,
    discoveryMembershipRetryCount: coverage.membershipRetriesByDiscovery ?? 0,
    discoveryIgnoredCount: coverage.ignoredByDiscovery,
    discoveryDeniedCount: coverage.deniedByDiscovery,
    discoveryUnrepresentablePathCount: coverage.unrepresentablePathsByDiscovery ?? 0,
    discoverySkippedLinkCount: coverage.skippedSymbolicLinksByDiscovery ?? 0,
    discoveryUnavailableDirectoryCount: coverage.unavailableDirectoriesByDiscovery ?? 0,
    discoveryOversizedDirectoryCount: coverage.oversizedDirectoriesByDiscovery ?? 0,
    discoverySystemNoisePrunedCount: coverage.systemNoisePrunedByDiscovery ?? 0,
  };
}

function namedDirectoryFocusActivityExtra(
  focus: NamedDirectoryFocusObservation | undefined,
): Readonly<Record<string, unknown>> {
  return focus === undefined
    ? {}
    : {
        namedDirectoryFocusState: focus.state,
        namedDirectoryCount: focus.directoryCount,
        namedDirectoryAmbiguousTermCount: focus.ambiguousTermCount,
        namedDirectoryCandidateFileCount: focus.candidateFileCount,
        namedDirectoryObservedFileCount: focus.observedFileCount,
        namedDirectoryRetainedFileCount: focus.retainedFileCount,
        namedDirectoryDocumentCount: focus.documentCount,
        namedDirectoryChargedBytes: focus.chargedBytes,
      };
}

function logSourceEvidenceDetails(
  logger: ServerLogger,
  identity: ConnectedContextActivityIdentity,
  execution: ConnectedContextExecution,
  correlationId: string,
): void {
  const observed = execution.status.sourceDecision;
  const observation =
    observed === undefined
      ? { activityDetailStatus: "unavailable" as const }
      : {
          activityDetailStatus: "complete" as const,
          sourceDescriptorPathCount: observed.sourceDescriptorPathCount,
          ...namedDirectoryFocusActivityExtra(observed.namedDirectoryFocus),
        };
  logger.info(() =>
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_EVIDENCE_DETAILS_OPERATION,
      { correlationId },
      {
        codeRedactionRevision: CODE_REDACTION_REVISION,
        scopeIdentitySha256: identity.scopeIdentitySha256,
        queryIdentitySha256: identity.queryIdentitySha256,
        ...observation,
        codeIndexSourceBudgetReachedCount: execution.structural.codeIndexSourceBudgetReachedCount,
        ...discoveryChurnActivityExtra(execution.output.pack.diagnostics?.coverage),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function logConnectedContextCompletion(
  logger: ServerLogger,
  identity: ConnectedContextActivityIdentity,
  execution: ConnectedContextExecution,
  correlationId: string,
  durationMs: number,
  metadataUnavailableInspectionCount: number,
): void {
  logger.info(() =>
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_COMPLETION_DETAILS_OPERATION,
      { correlationId },
      safeCompletionDetailsActivityExtra(identity, execution, correlationId),
    ),
  );
  logger.info(() =>
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_SOURCE_DETAILS_OPERATION,
      { correlationId },
      {
        ...sourceDetailsActivityExtra(identity, execution, correlationId),
        metadataUnavailableInspectionCount,
      },
    ),
  );
  logger.info(() =>
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_SELECTION_DETAILS_OPERATION,
      { correlationId },
      selectionDetailsActivityExtra(identity, execution.status),
    ),
  );
  logSourceEvidenceDetails(logger, identity, execution, correlationId);
  logger.info(() =>
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_COMPLETED_OPERATION,
      { correlationId, durationMs },
      safeCompletionActivityExtra(identity, execution, correlationId),
    ),
  );
}

function logConnectedContextClarification(
  logger: ServerLogger,
  identity: ConnectedContextActivityIdentity,
  plan: ExplorationPlan,
  correlationId: string,
  durationMs: number,
): void {
  logger.info(() =>
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_CLARIFICATION_OPERATION,
      { correlationId, durationMs },
      {
        scopeIdentitySha256: identity.scopeIdentitySha256,
        queryIdentitySha256: identity.queryIdentitySha256,
        clarificationReason: plan.clarification?.reason ?? "scope-invalid",
        retrievalIntent: plan.retrievalIntent,
        directEvidenceLookup: plan.directEvidenceLookup,
        anchorCount: plan.anchors.length,
        plannedRingCount: plan.rings.length,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function logConnectedContextFailure(
  logger: ServerLogger,
  identity: ConnectedContextActivityIdentity,
  error: unknown,
  progress: ConnectedContextProgress,
  correlationId: string,
  durationMs: number,
): void {
  const errorKind = safeConnectedContextErrorKind(error);
  const cancelled = isConnectedContextCancellation(error, errorKind);
  const event = (): ServerLogEvent =>
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_FAILED_OPERATION,
      { correlationId, durationMs, errorKind },
      safeFailureActivityExtra(identity, error, progress, cancelled, correlationId),
    );
  if (cancelled) logger.warn(event);
  else logger.error(event);
}

function createConnectedContextActivity(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  nowMs: () => number,
  logicalStartMs: number,
): ConnectedContextActivity {
  const sink = deps.activityLog ?? processServerLogSink();
  const logger = createServerLogger({
    sink,
    level: "debug",
  });
  const correlationId = correlationIdOrUnknown(deps.correlationId);
  const identity = connectedContextActivityIdentity(input);
  const logElapsed = startLogTimer();
  let metadataUnavailableInspectionCount = 0;
  return {
    sink,
    symbolReadFailure: createSymbolReadFailureObserver(logger, correlationId),
    elapsedMs: (): number => Math.max(0, nowMs() - logicalStartMs),
    started: (): void => {
      logger.info(() =>
        activityLogEvent(
          SEARCH_CONNECTED_CONTEXT_STARTED_OPERATION,
          { correlationId },
          commonActivityExtra(identity),
        ),
      );
    },
    completed: (execution): void => {
      logConnectedContextCompletion(
        logger,
        identity,
        execution,
        correlationId,
        logElapsed(),
        metadataUnavailableInspectionCount,
      );
    },
    clarification: (plan): void => {
      logConnectedContextClarification(logger, identity, plan, correlationId, logElapsed());
    },
    metadataUnavailable: (error, scopePath): void => {
      metadataUnavailableInspectionCount += 1;
      logger.warn(() => metadataUnavailableEvent(error, scopePath, identity, correlationId));
    },
    failed: (error, progress): void => {
      logConnectedContextFailure(logger, identity, error, progress, correlationId, logElapsed());
    },
  };
}

function fallbackConnectedContextActivity(
  nowMs: () => number,
  logicalStartMs: number,
): ConnectedContextActivity {
  return {
    symbolReadFailure: createSymbolReadFailureObserver(undefined, undefined),
    elapsedMs: (): number => Math.max(0, nowMs() - logicalStartMs),
    metadataUnavailable: (): void => undefined,
    clarification: (): void => undefined,
    started: (): void => undefined,
    completed: (): void => undefined,
    failed: (): void => undefined,
  };
}

function safeActivityCorrelationId(deps: OrchestratorDeps): string {
  const record = isRecord(deps) ? deps : {};
  const value = activityProperty(record, "correlationId");
  return correlationIdOrUnknown(typeof value === "string" ? value : undefined);
}

function safeConnectedContextActivity(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  nowMs: () => number,
  logicalStartMs: number,
): ConnectedContextActivity {
  try {
    return createConnectedContextActivity(input, deps, nowMs, logicalStartMs);
  } catch (error) {
    reportServerLogFailure(error, {
      op: "search.connected-context.started",
      correlationId: safeActivityCorrelationId(deps),
    });
    return fallbackConnectedContextActivity(nowMs, logicalStartMs);
  }
}

function connectedContextExecution(
  pack: ConnectedContextPack,
  plan: ExplorationPlan,
  activity: ConnectedContextActivity,
  status: ConnectedContextCompletionStatus,
  structural: StructuralRequestContextPoolDiagnostics,
  workspaceIndex: WorkspaceIndexActivityDiagnostics,
  workspaceIo: WorkspaceIoActivityDiagnostics,
): ConnectedContextExecution {
  return {
    output: { pack, elapsedMs: activity.elapsedMs(), plan },
    status,
    structural,
    workspaceIndex,
    workspaceIo,
  };
}

function connectedContextSearchInputs(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): SearchInputs {
  const { workspaceIndex } = context;
  return {
    observeSourceDecision: (observation): void => {
      runtime.progress.sourceDecision = observation;
    },
    discoverDefinitions: (governor, evidence) =>
      discoverDefinitionsBeforeGraphs(
        liveGroundedPackInputs(input, deps, plan, runtime, context, { ...evidence, governor }),
      ),
    scopeContextBytesMax: plan.budget.excerptBytesMax,
    observeScopeContext: (observation): void => {
      runtime.progress.scopeContextObservation = observation;
    },
    hasGitMetadata: context.hasGitMetadata,
    recentPaths: context.worktreeRecency?.paths.map((path) => path.path),
    searchScope: context.searchScope,
    rejectedPaths: [...runtime.rejectedExplicitPaths],
    query: input.query,
    targetDecision: plan.targetDecision ?? resolveQueryTargetDecision(input.query, plan.anchors),
    anchors: planSearchAnchors(plan),
    retrievalIntent: effectiveRetrievalIntent(plan),
    fs: context.ringFs,
    nowMs: runtime.nowMs,
    signal: deps.signal,
    ...(workspaceIndex === undefined ? {} : { workspaceIndex }),
    workspaceIndexActivity: context.workspaceIndexActivity,
    repoSemanticSearchProvider: deps.repoSemanticSearchProvider ?? deps.semanticSearchProvider,
    repoSemanticSearchProviderFor: groundedSemanticProviderFactory(deps, runtime, context),
    gitFileHistoryEvidence: deps.gitFileHistoryEvidence ?? defaultGitFileHistoryEvidenceProvider,
    correlationId: deps.correlationId,
    structuralContexts: context.structuralContexts,
    deadlineAtMs: context.deadlineAtMs,
  };
}

function eligibleFocusedFileReferences(references: readonly SearchReference[]): boolean {
  return references.length > 0 && references.every((reference) => reference.path.includes("/"));
}

function focusedTargetsMatchReferences(
  plan: ExplorationPlan,
  references: readonly SearchReference[],
): boolean {
  return (
    plan.targetDecision?.namedFileOnly === true &&
    plan.targetDecision.targets.every((target) =>
      references.some((reference) => reference.path.toLowerCase() === target.term),
    )
  );
}

function permitsFocusedFileQuery(input: OrchestratorInput, plan: ExplorationPlan): boolean {
  return (
    input.query.kind === "natural-language" &&
    plan.targetDecision?.kind !== "literal-search" &&
    effectiveRetrievalIntent(plan) !== "diagnostic-search" &&
    !requiresRelationshipOrHistoryRings(input.query)
  );
}

function isFocusedFileQuery(input: OrchestratorInput, plan: ExplorationPlan): boolean {
  const references = plan.references?.filter((reference) => reference.origin === "query") ?? [];
  return (
    permitsFocusedFileQuery(input, plan) &&
    plan.targetDecision?.definitionRequested === false &&
    eligibleFocusedFileReferences(references) &&
    focusedTargetsMatchReferences(plan, references)
  );
}

function unavailableFileTargetSummary(
  input: OrchestratorInput,
  plan: ExplorationPlan,
  admission: ExplicitPathAdmission,
  governor: GovernorState,
): RingRunSummary | undefined {
  if (!isFocusedFileQuery(input, plan) || admission.selections.length !== 0) return undefined;
  const { explicitPathRejectedCount, explicitPathAnchorCount } = admission.observation;
  if (explicitPathRejectedCount === 0 || explicitPathRejectedCount !== explicitPathAnchorCount)
    return undefined;
  return {
    ...newRingEvidence(),
    governor: complete(governor),
    decisions: {
      ...newRingDecisions(),
      skippedRingKinds: plan.rings.map((ring) => ring.kind),
      ringSkipReasons: ["explicit-target-unavailable"],
    },
  };
}

function focusedFileContext(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
  plan: ExplorationPlan,
  admission: ExplicitPathAdmission,
): LiveRetrievalContext {
  const selections = admission.selections;
  if (
    !isFocusedFileQuery(input, plan) ||
    selections.length === 0 ||
    !selections.every((selection) => selection.path.includes("/") && selection.origin === "query")
  )
    return context;
  // Admission has already established canonical selected-scope membership. Focus discovery on
  // the named files; unrelated lexical vocabulary cannot broaden this bounded factual lookup.
  const searchScope = {
    ...context.searchScope,
    relativePaths: [...new Set(selections.map((selection) => selection.path))],
  };
  const structuralContexts = liveStructuralContexts(
    searchScope,
    context.ringFs,
    runtime,
    context.deadlineAtMs,
    context.workspaceIndexActivity,
    deps.signal,
  );
  runtime.progress.structuralContexts = structuralContexts;
  return { ...context, searchScope, structuralContexts };
}

function emptyWorkspaceIoActivityDiagnostics(): WorkspaceIoActivityDiagnostics {
  return {
    readDirCalls: 0,
    readDirEntries: 0,
    statCalls: 0,
    realPathCalls: 0,
    existsCalls: 0,
    contentReadCalls: 0,
    contentReadBytes: 0,
  };
}

function addWorkspaceIoPayloadCount(
  counters: MutableWorkspaceIoActivityCounters,
  key: "readDirEntries" | "contentReadBytes",
  value: unknown,
): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
  counters[key] = Math.min(Number.MAX_SAFE_INTEGER, counters[key] + value);
}

function recordTextPayload(counters: MutableWorkspaceIoActivityCounters, value: string): string {
  try {
    addWorkspaceIoPayloadCount(counters, "contentReadBytes", Buffer.byteLength(value, "utf8"));
  } catch {
    // Observability must never replace the workspace result supplied by the owning port.
  }
  return value;
}

function recordDescriptorPayload(
  counters: MutableWorkspaceIoActivityCounters,
  value: WorkspaceDescriptorUtf8Read,
): void {
  try {
    addWorkspaceIoPayloadCount(counters, "contentReadBytes", value.sizeBytes);
  } catch {
    // Observability must never evaluate a hostile projection outside its own failure boundary.
  }
}

function recordBytePayload<T extends Uint8Array>(
  counters: MutableWorkspaceIoActivityCounters,
  value: T,
): T {
  try {
    addWorkspaceIoPayloadCount(counters, "contentReadBytes", value.byteLength);
  } catch {
    // Observability must never replace the workspace result supplied by the owning port.
  }
  return value;
}

function observedWorkspaceFileReader(
  reader: WorkspaceFileReader,
  counters: MutableWorkspaceIoActivityCounters,
): WorkspaceFileReader {
  return {
    close: (): Promise<void> => reader.close(),
    readRange: async (startByte, length): Promise<Uint8Array> => {
      counters.contentReadCalls += 1;
      return recordBytePayload(counters, await reader.readRange(startByte, length));
    },
  };
}

function workspaceFsProperty<Key extends keyof WorkspaceFs>(
  fs: WorkspaceFs,
  key: Key,
): WorkspaceFs[Key] | undefined {
  try {
    return fs[key];
  } catch {
    return undefined;
  }
}

function observedDescriptorRead(
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
): Pick<WorkspaceFs, "readFileUtf8SameDescriptor"> | Record<string, never> {
  const descriptorRead = workspaceFsProperty(fs, "readFileUtf8SameDescriptor");
  if (descriptorRead === undefined) return {};
  return {
    readFileUtf8SameDescriptor: (
      path: string,
      maxBytes: number,
      hardLinkPolicy: WorkspaceHardLinkPolicy,
      expected: WorkspaceStat,
    ): WorkspaceDescriptorUtf8Read => {
      counters.contentReadCalls += 1;
      const result = descriptorRead.call(fs, path, maxBytes, hardLinkPolicy, expected);
      recordDescriptorPayload(counters, result);
      return result;
    },
  };
}

function observedContainedDescriptorRead(
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
): Pick<WorkspaceFs, "readFileUtf8WithinRootSameDescriptor"> | Record<string, never> {
  const containedDescriptorRead = workspaceFsProperty(fs, "readFileUtf8WithinRootSameDescriptor");
  if (containedDescriptorRead === undefined) return {};
  return {
    readFileUtf8WithinRootSameDescriptor: (
      canonicalRoot: string,
      path: string,
      maxBytes: number,
      hardLinkPolicy: WorkspaceHardLinkPolicy,
      completeness: WorkspaceDescriptorReadCompleteness,
    ): WorkspaceDescriptorUtf8Read => {
      counters.contentReadCalls += 1;
      const result = containedDescriptorRead.call(
        fs,
        canonicalRoot,
        path,
        maxBytes,
        hardLinkPolicy,
        completeness,
      );
      recordDescriptorPayload(counters, result);
      return result;
    },
  };
}

function observedPrefixRead(
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
): Pick<WorkspaceFs, "readFileUtf8Prefix"> | Record<string, never> {
  const prefixRead = workspaceFsProperty(fs, "readFileUtf8Prefix");
  if (prefixRead === undefined) return {};
  return {
    readFileUtf8Prefix: (
      path: string,
      maxBytes: number,
      hardLinkPolicy: WorkspaceHardLinkPolicy,
      expected: WorkspaceStat,
    ): string => {
      counters.contentReadCalls += 1;
      return recordTextPayload(
        counters,
        prefixRead.call(fs, path, maxBytes, hardLinkPolicy, expected),
      );
    },
  };
}

function observedSynchronousContentReads(
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
): Partial<WorkspaceFs> {
  return {
    ...observedDescriptorRead(fs, counters),
    ...observedContainedDescriptorRead(fs, counters),
    ...observedPrefixRead(fs, counters),
  };
}

function observedAsyncByteRead(
  read: (
    path: string,
    maxBytes: number,
    hardLinkPolicy: WorkspaceHardLinkPolicy,
    expected: WorkspaceStat,
  ) => Promise<Uint8Array>,
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
): (
  path: string,
  maxBytes: number,
  hardLinkPolicy: WorkspaceHardLinkPolicy,
  expected: WorkspaceStat,
) => Promise<Uint8Array> {
  return async (path, maxBytes, hardLinkPolicy, expected): Promise<Uint8Array> => {
    counters.contentReadCalls += 1;
    return recordBytePayload(
      counters,
      await read.call(fs, path, maxBytes, hardLinkPolicy, expected),
    );
  };
}

function observedAsyncContentReads(
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
): Partial<WorkspaceFs> {
  const byteRead = workspaceFsProperty(fs, "readFileBytes");
  const rangeRead = workspaceFsProperty(fs, "readFileRange");
  const openReader = workspaceFsProperty(fs, "openFileReader");
  return {
    ...(byteRead === undefined
      ? {}
      : { readFileBytes: observedAsyncByteRead(byteRead, fs, counters) }),
    ...(rangeRead === undefined
      ? {}
      : {
          readFileRange: async (
            path: string,
            start: number,
            length: number,
            hardLinkPolicy: WorkspaceHardLinkPolicy,
            expected: WorkspaceStat,
          ): Promise<Uint8Array> => {
            counters.contentReadCalls += 1;
            return recordBytePayload(
              counters,
              await rangeRead.call(fs, path, start, length, hardLinkPolicy, expected),
            );
          },
        }),
    ...(openReader === undefined
      ? {}
      : {
          openFileReader: async (
            path: string,
            hardLinkPolicy: WorkspaceHardLinkPolicy,
            expected: WorkspaceStat,
          ): Promise<WorkspaceFileReader> => {
            counters.contentReadCalls += 1;
            return observedWorkspaceFileReader(
              await openReader.call(fs, path, hardLinkPolicy, expected),
              counters,
            );
          },
        }),
  };
}

function observedCanonicalWorkspaceRoot(
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
  canonicalRoots: Map<string, string>,
  observedRealPath: (absolutePath: string) => string,
  absoluteRoot: string,
): string {
  const key = resolve(absoluteRoot);
  const cached = canonicalRoots.get(key);
  if (cached !== undefined) return cached;
  const canonicalRoot = workspaceFsProperty(fs, "canonicalWorkspaceRoot");
  if (canonicalRoot === undefined) {
    const canonical = observedRealPath(absoluteRoot);
    canonicalRoots.set(key, canonical);
    return canonical;
  }
  counters.realPathCalls += 1;
  const canonical = canonicalRoot.call(fs, absoluteRoot);
  canonicalRoots.set(key, canonical);
  return canonical;
}

function observedDirectoryIteration(
  fs: WorkspaceFs,
  counters: MutableWorkspaceIoActivityCounters,
  onCleanupFailure: (error: unknown) => void,
  request: {
    readonly cleanup: ReturnType<typeof directoryCleanupTracker>;
    readonly directoryListings: RequestDirectoryListings;
  },
): Pick<WorkspaceFs, "iterateDirectory"> {
  const iterate = workspaceFsProperty(fs, "iterateDirectory");
  if (iterate === undefined) return {};
  return {
    iterateDirectory: (path): AsyncIterable<WorkspaceDirEntry> => {
      counters.readDirCalls += 1;
      const recorder = request.directoryListings.recorder(path);
      return observeDirectoryIteration(
        iterate.call(fs, path),
        (entry): void => {
          addWorkspaceIoPayloadCount(counters, "readDirEntries", 1);
          recorder.entry(entry);
        },
        onCleanupFailure,
        request.cleanup.observe,
        recorder.complete,
      );
    },
  };
}

function requestScopedWorkspaceFs(
  fs: WorkspaceFs,
  onCleanupFailure: (error: unknown) => void,
): WorkspaceIoActivity {
  const counters: MutableWorkspaceIoActivityCounters = emptyWorkspaceIoActivityDiagnostics();
  const canonicalRoots = new Map<string, string>();
  const cleanup = directoryCleanupTracker();
  const directoryListings = new RequestDirectoryListings();
  const observedRealPath = (absolutePath: string): string => {
    counters.realPathCalls += 1;
    return fs.realPath(absolutePath);
  };
  const observedFs = preserveOwnedRootAuthority(fs, {
    readFileUtf8: (absolutePath): string => {
      counters.contentReadCalls += 1;
      return recordTextPayload(counters, fs.readFileUtf8(absolutePath));
    },
    stat: (absolutePath): WorkspaceStat => {
      counters.statCalls += 1;
      return fs.stat(absolutePath);
    },
    readDir: (absolutePath, maxEntries): readonly WorkspaceDirEntry[] => {
      counters.readDirCalls += 1;
      const entries = fs.readDir(absolutePath, maxEntries);
      try {
        addWorkspaceIoPayloadCount(counters, "readDirEntries", entries.length);
      } catch {
        // Observability must never replace the workspace result supplied by the owning port.
      }
      return entries;
    },
    realPath: observedRealPath,
    exists: (absolutePath): boolean => {
      counters.existsCalls += 1;
      return fs.exists(absolutePath);
    },
    ...observedDirectoryIteration(fs, counters, onCleanupFailure, { cleanup, directoryListings }),
    ...observedSynchronousContentReads(fs, counters),
    ...observedAsyncContentReads(fs, counters),
    canonicalWorkspaceRoot: (absoluteRoot): string =>
      observedCanonicalWorkspaceRoot(fs, counters, canonicalRoots, observedRealPath, absoluteRoot),
  });
  return {
    fs: observedFs,
    diagnostics: (): WorkspaceIoActivityDiagnostics => ({ ...counters }),
    pendingCleanupCount: cleanup.pendingCount,
    directoryListings,
  };
}

// One request-wide sentinel cap for the ring-retrieval directory snapshot (#3347 P1). Ring
// consumers do not agree on a per-directory cap: the lexical ring's candidate discovery, the
// structural ring's own SearchLimits, and the symbol-file / document-reference search contexts each
// derive an entry budget from their own `maxFilesScanned`, so ONE request asks the SAME directory
// for several listings at caps orders of magnitude apart — measured against this pipeline with the
// snapshot disabled, four enumerations of one workspace root at 10_001 apiece on one fixture and at
// 56_301 / 30_701 / 100_001 / 500_001 on another, and a selected directory at 25 for a `files`
// scope. Reading at the caller's own cap and retaining the listing only when it came back BELOW
// that cap therefore kept exactly the cheap case and dropped the expensive one: a directory whose
// fan-out reaches a cap was discarded and re-enumerated by every later consumer, which is where a
// repeated walk costs the most. Reading once at a cap chosen before the first ring instead lets
// every later consumer be served from that single listing.
//
// 500_001 is the largest of those measured caps (the symbol-file / document-reference search
// contexts' 10_000-file scan budget, expanded by the workspace layer's candidate-discovery entry
// budget). Nothing depends on that number for CORRECTNESS: a request the snapshot cannot answer
// exactly — an uncapped read, or a cap beyond a snapshot that already overflowed — falls through to
// a real read rather than returning a silent subset. It buys the single-enumeration property, and
// the cost it trades for it is that the FIRST consumer to touch a directory pays the sentinel read
// instead of its own smaller one. In a request that also walks the directory that is a move, not an
// addition — the walk would have made the larger read anyway, and every consumer after it now makes
// none; a directory touched only by a small probe pays the sentinel read in place of that probe.
const RING_DISCOVERY_SENTINEL_ENTRIES = 500_001;

interface RingDirectorySnapshot {
  readonly entries: readonly WorkspaceDirEntry[];
  // True when the directory holds MORE entries than this snapshot captured, so the snapshot can
  // only answer a request whose cap it can satisfy exactly.
  readonly overflowed: boolean;
}

// Every consumer of `readDir` that ring retrieval feeds either (a) treats a capped read that comes
// back at its cap as an opaque "too many entries, reject this directory" signal — a count
// comparison, not an ordering assumption (discovery.ts) — or (b) hashes the returned entries
// through `workspaceDirectoryFingerprint`, which sorts before hashing and is therefore
// order-independent. Serving the first `maxEntries` of the snapshot is consequently observably
// identical to a fresh read at that cap. Returning `undefined` means the snapshot CANNOT answer
// exactly: it overflowed and the caller asked for more than it holds, so the caller must see a real
// read instead of a subset the snapshot cannot prove is the whole answer.
function sliceRingDirectorySnapshot(
  snapshot: RingDirectorySnapshot,
  maxEntries: number | undefined,
): readonly WorkspaceDirEntry[] | undefined {
  const { entries, overflowed } = snapshot;
  if (maxEntries !== undefined && maxEntries <= entries.length) {
    return maxEntries === entries.length ? entries : entries.slice(0, maxEntries);
  }
  return overflowed ? undefined : entries;
}

function ringDirectorySnapshot(
  fs: WorkspaceFs,
  snapshots: Map<string, RingDirectorySnapshot>,
  absolutePath: string,
): RingDirectorySnapshot {
  const cached = snapshots.get(absolutePath);
  if (cached !== undefined) return cached;
  // One entry past the sentinel: coming back at or below the sentinel is proof nothing was left
  // unread, which is what lets a later consumer with a larger cap be answered from this listing.
  const entries = fs.readDir(absolutePath, RING_DISCOVERY_SENTINEL_ENTRIES + 1);
  const snapshot: RingDirectorySnapshot = {
    entries,
    overflowed: entries.length > RING_DISCOVERY_SENTINEL_ENTRIES,
  };
  snapshots.set(absolutePath, snapshot);
  return snapshot;
}

// A side effect worth naming: because every ring consumer is served from the same snapshot, they
// all see ONE generation of each directory. Four independent enumerations could each observe a
// different generation of the same directory and mix them across the rings of one request; the port
// detects a replacement around each single enumeration, but nothing reconciled the four against
// each other.
//
// Scoped to ring retrieval only — a fresh wrapper around `runtime.fs`, not a change to `runtime.fs`
// itself — so project-metadata discovery (deterministicMetadataEvidence's package.json/pom.xml
// probing, which deliberately re-reads a directory at escalating small caps to detect and report a
// genuine enumeration failure) keeps making its own real, individually observable calls against the
// unwrapped fs. `runtime.fs`'s own methods are plain closures with no `this` dependency (see
// requestScopedWorkspaceFs), so spreading it to forward every other method verbatim is safe.
function ringDiscoveryFs(fs: WorkspaceFs): WorkspaceFs {
  const snapshots = new Map<string, RingDirectorySnapshot>();
  return preserveOwnedRootAuthority(fs, {
    ...fs,
    readDir: (absolutePath, maxEntries): readonly WorkspaceDirEntry[] =>
      sliceRingDirectorySnapshot(ringDirectorySnapshot(fs, snapshots, absolutePath), maxEntries) ??
      fs.readDir(absolutePath, maxEntries),
  });
}

// Internal seam: package-local tests drive the ring-retrieval snapshot at fan-outs and caps the
// production rings only reach on a workspace far too large to seed in a unit test.
export function _ringDiscoveryFsForTests(fs: WorkspaceFs): WorkspaceFs {
  return ringDiscoveryFs(fs);
}

export const _RING_DISCOVERY_SENTINEL_ENTRIES_FOR_TESTS = RING_DISCOVERY_SENTINEL_ENTRIES;

function liveStructuralContexts(
  searchScope: SearchScope,
  fs: WorkspaceFs,
  runtime: ConnectedContextRuntime,
  deadlineAtMs: number,
  workspaceIndexActivity: WorkspaceIndexActivity,
  signal: AbortSignal | undefined,
): StructuralRequestContextPool {
  return createStructuralRequestContextPool(
    searchScope,
    fs,
    runtime.nowMs,
    deadlineAtMs,
    workspaceIndexActivity,
    signal,
    (scopePath) => !runtime.rejectedExplicitPaths.has(scopePath),
  );
}

interface LiveRetrievalContext {
  readonly worktreeStatusDurationMs?: number | undefined;
  readonly worktreeRecency?: WorktreeRecencyResult | undefined;
  readonly hasGitMetadata: boolean;
  readonly deadlineAtMs: number;
  readonly searchScope: SearchScope;
  readonly ringFs: WorkspaceFs;
  readonly structuralContexts: StructuralRequestContextPool;
  readonly workspaceIndexActivity: WorkspaceIndexActivity;
  readonly workspaceIndex: WorkspaceIndex | undefined;
}

function detectConnectedContextWorkspace(root: string, fs: WorkspaceFs): WorkspaceInfo {
  return detectWorkspaceAt(root, fs, { scanSourceFilesForLanguages: false });
}

// The workspace a Chat retrieval reads carries the retrieval's content policy, so every read,
// search hit, excerpt and index of that workspace follows it (#4098).
function connectedContextDetector(
  deps: Pick<OrchestratorDeps, "detectWorkspace" | "contentRedaction" | "contentSecrets">,
): (root: string, fs: WorkspaceFs) => WorkspaceInfo {
  const detect = deps.detectWorkspace ?? detectConnectedContextWorkspace;
  if (deps.contentRedaction !== "preserve") return detect;
  const contentSecrets = deps.contentSecrets;
  return (root, fs): WorkspaceInfo => ({
    ...detect(root, fs),
    contentRedaction: "preserve",
    ...(contentSecrets === undefined ? {} : { contentSecrets }),
  });
}

// #3347 P2: detection previously received the observed raw filesystem with no request signal or
// deadline, so its first time check happened only after `detect` returned — a hostile or merely
// huge workspace could stat past the deadline before the request noticed. Guard the sync core
// operations detection actually performs (stat/exists/readFileUtf8/realPath/readDir) with the SAME
// cancellation/deadline control the rest of this request honors — the check-run-check pattern
// `metadataTraversalOperation` already uses to bound the deterministic-metadata traversal — so a
// trip lands BETWEEN two detector filesystem operations, not only after `detect` returns. Unlike
// `metadataTraversalFs`, this spreads `fs` first (safe: `runtime.fs`'s methods are plain closures
// with no `this` dependency, see requestScopedWorkspaceFs/ringDiscoveryFs) so every OTHER method —
// including the async descriptor/range readers detection never calls but callers may still probe —
// stays forwarded unguarded, rather than silently dropped.
function detectionGuardedFs(fs: WorkspaceFs, control: MetadataTraversalControl): WorkspaceFs {
  const run = <T>(operation: () => T): T => metadataTraversalOperation(control, operation);
  return preserveOwnedRootAuthority(fs, {
    ...fs,
    readFileUtf8: (path): string => run(() => fs.readFileUtf8(path)),
    stat: (path): WorkspaceStat => run(() => fs.stat(path)),
    readDir: (path, maxEntries): readonly WorkspaceDirEntry[] =>
      run(() => fs.readDir(path, maxEntries)),
    realPath: (path): string => run(() => fs.realPath(path)),
    exists: (path): boolean => run(() => fs.exists(path)),
  });
}

function explorationDeadlineAtMs(startedAtMs: number, budget: ExplorationBudget): number {
  return budget.elapsedMsMax === null
    ? Number.POSITIVE_INFINITY
    : startedAtMs + Math.max(0, budget.elapsedMsMax);
}

// Metadata only: the existing hardened Git membership resolver still validates ownership in the
// selected cwd. Finding an ancestor marker never changes the selected evidence root or scope.
// The original metadata deadline/abort guard bounds each probe; filesystem-root termination keeps
// legitimate deeply nested selections discoverable without an arbitrary ancestor-depth cutoff.
function hasConnectedGitMetadata(root: string, fs: WorkspaceFs): boolean {
  let current = root;
  for (;;) {
    if (fs.exists(resolve(current, ".git"))) return true;
    const parent = parentDirectory(current);
    if (parent === current) return false;
    current = parent;
  }
}

function prepareLiveRetrievalContext(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  runtime: ConnectedContextRuntime,
): LiveRetrievalContext {
  const deadlineAtMs = explorationDeadlineAtMs(runtime.requestStartedAtMs, plan.budget);
  runtime.progress.phase = "workspace-detection";
  const detectionControl: MetadataTraversalControl = {
    signal: deps.signal,
    nowMs: runtime.nowMs,
    deadlineAtMs,
  };
  const workspace = runtime.detect(
    runtime.workspaceRoot,
    detectionGuardedFs(runtime.fs, detectionControl),
  );
  const hasGitMetadata = hasConnectedGitMetadata(
    workspace.root,
    detectionGuardedFs(runtime.fs, detectionControl),
  );
  const searchScope = buildSearchScope(input.scope, workspace);
  const workspaceIndexSource =
    runtime.nowMs() < deadlineAtMs ? deps.workspaceIndexForRoot?.(workspace.root) : undefined;
  const workspaceIndexActivity = createWorkspaceIndexActivity(workspaceIndexSource);
  runtime.progress.workspaceIndexActivity = workspaceIndexActivity;
  const ringFs = ringDiscoveryFs(runtime.fs);
  const structuralContexts = liveStructuralContexts(
    searchScope,
    ringFs,
    runtime,
    deadlineAtMs,
    workspaceIndexActivity,
    deps.signal,
  );
  runtime.progress.structuralContexts = structuralContexts;
  return {
    hasGitMetadata,
    deadlineAtMs,
    searchScope,
    ringFs,
    structuralContexts,
    workspaceIndexActivity,
    workspaceIndex: workspaceIndexActivity.workspaceIndex,
  };
}

function liveGroundedPackInputs(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
  rings: RingRunSummary,
): AssembleGroundedPackInputs {
  return {
    sourceProgress: runtime.progress,
    worktreeRecency: context.worktreeRecency,
    recordMetadataUnavailable: runtime.activity.metadataUnavailable,
    recordSymbolReadFailure: runtime.activity.symbolReadFailure,
    input,
    deps,
    plan,
    rings,
    searchScope: context.searchScope,
    fs: context.ringFs,
    metadataFs: runtime.fs,
    nowMs: runtime.nowMs,
    structuralContexts: context.structuralContexts,
    workspaceIndex: context.workspaceIndex,
    deadlineAtMs: context.deadlineAtMs,
    hasGitMetadata: context.hasGitMetadata,
  };
}

async function retrieveAdmittedLiveRings(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  governor: GovernorState,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): Promise<{ readonly context: LiveRetrievalContext; readonly rings: RingRunSummary }> {
  const admitted = await liveExplicitPathAdmission(input, deps, plan, governor, runtime, context);
  const focused = focusedFileContext(input, deps, runtime, context, plan, admitted.admission);
  focused.structuralContexts.preferCodeIntelligenceSources(
    admitted.admission.selections.map((selection) => selection.path),
  );
  const unavailable = unavailableFileTargetSummary(
    input,
    plan,
    admitted.admission,
    admitted.governor,
  );
  if (unavailable !== undefined)
    runtime.progress.scopeContextObservation = gateRefusedScopeContext(plan.budget.excerptBytesMax);
  const discovered =
    unavailable ??
    (await runAllRings(
      plan.rings,
      {
        ...connectedContextSearchInputs(input, deps, plan, runtime, focused),
        admittedPaths: admitted.admission.selections.map((selection) => selection.path),
      },
      admitted.governor,
    ));
  const rings = withAdmittedExplicitPaths(
    { ...discovered, referenceObservation: admitted.observation },
    admitted.admission,
    input,
    runtime.nowMs,
    context.hasGitMetadata,
  );
  return { context: focused, rings };
}

async function retrieveLiveConnectedContext(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  governor: GovernorState,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): Promise<ConnectedContextExecution> {
  runtime.progress.phase = "ring-retrieval";
  const { context: focused, rings } = await retrieveAdmittedLiveRings(
    input,
    deps,
    plan,
    governor,
    runtime,
    context,
  );
  throwIfCancelled(deps.signal);
  runtime.progress.phase = "pack-assembly";
  const assembled = await assembleGroundedPack(
    liveGroundedPackInputs(input, deps, plan, runtime, focused, rings),
  );
  throwIfCancelled(deps.signal);
  const workspaceIndex = context.workspaceIndexActivity.diagnostics();
  const execution = connectedContextExecution(
    assembled.pack,
    plan,
    runtime.activity,
    {
      ...liveRetrievalCompletion(workspaceIndex.providerStatus, assembled, rings.decisions),
      ...liveWorktreeCompletion(context, assembled.pack),
      semanticFreshness: groundedSemanticFreshnessSummary(
        runtime.progress.semanticFreshness ?? [],
        assembled.pack,
      ),
      scopeContextObservation: runtime.progress.scopeContextObservation,
      sourceDecision: runtime.progress.sourceDecision,
    },
    context.structuralContexts.diagnostics(),
    workspaceIndex,
    runtime.workspaceIoActivity.diagnostics(),
  );
  return withDeclarationScopeResolver(execution, input, deps, runtime, context);
}

function withDeclarationScopeResolver(
  execution: ConnectedContextExecution,
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): ConnectedContextExecution {
  return {
    ...execution,
    output: {
      ...execution.output,
      declarationScopeIndexFor: (paths) =>
        declarationScopeIndex(paths, input, deps, runtime, context),
    },
  };
}

function declarationScopeIndex(
  paths: readonly string[],
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): ReadonlyMap<string, "unread-in-scope"> {
  const verified = new Map<string, "unread-in-scope">();
  for (const path of paths.slice(0, 3)) {
    throwIfCancelled(deps.declarationVerificationSignal ?? deps.signal);
    if (runtime.nowMs() >= context.deadlineAtMs) break;
    if (
      admissibleDeclaredScopePath(path, {
        scope: input.scope,
        searchScope: context.searchScope,
        fs: runtime.fs,
        hasGitMetadata: context.hasGitMetadata,
      })
    )
      verified.set(path, "unread-in-scope");
  }
  return verified;
}

function withRetrievalSourceDiagnostics(
  pack: ConnectedContextPack,
  progress: ConnectedContextProgress,
  nowMs: number,
): ConnectedContextPack {
  const observedScopeState = progress.scopeContextObservation?.state;
  const scopeState = observedScopeState === "empty" ? undefined : observedScopeState;
  const semanticState = progress.sourceDecision?.semanticProviderDisposition;
  const staleMarkers = staleSemanticMarker(
    groundedSemanticFreshnessSummary(progress.semanticFreshness ?? [], pack),
    nowMs,
  );
  const sourceDiagnostics = {
    scopeContextState: scopeState,
    semanticProviderDisposition: semanticState,
  };
  if (sameRetrievalSourceDiagnostics(pack, sourceDiagnostics, staleMarkers)) return pack;
  return {
    ...pack,
    uncertainty: [
      ...pack.uncertainty.filter((marker) => !isRetrievalSemanticStaleMarker(marker)),
      ...staleMarkers,
    ],
    diagnostics: {
      rankedCandidates: [],
      ...pack.diagnostics,
      ...sourceDiagnostics,
    },
  };
}

function sameRetrievalSourceDiagnostics(
  pack: ConnectedContextPack,
  diagnostics: Pick<
    NonNullable<ConnectedContextPack["diagnostics"]>,
    "scopeContextState" | "semanticProviderDisposition"
  >,
  staleMarkers: readonly UncertaintyMarker[],
): boolean {
  const priorStale = pack.uncertainty.filter(isRetrievalSemanticStaleMarker);
  return (
    pack.diagnostics?.scopeContextState === diagnostics.scopeContextState &&
    pack.diagnostics?.semanticProviderDisposition === diagnostics.semanticProviderDisposition &&
    priorStale.length === staleMarkers.length &&
    priorStale.every((marker, index) => marker.claim === staleMarkers[index]?.claim)
  );
}

function isRetrievalSemanticStaleMarker(marker: UncertaintyMarker): boolean {
  return marker.kind === "stale-evidence" && marker.claim.startsWith("stale-semantic: ");
}

function metadataInjectionReason(
  input: OrchestratorInput,
  plan: ExplorationPlan,
): DiagnosticReferenceObservation["metadataInjectionReason"] {
  const intent = effectiveRetrievalIntent(plan);
  if (intent === "project-metadata" || intent === "repository-overview") return "intent";
  return wantsProjectMetadata(input, intent) ? "pattern" : "none";
}

async function liveExplicitPathAdmission(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  governor: GovernorState,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): Promise<{
  readonly admission: ExplicitPathAdmission;
  readonly observation: DiagnosticReferenceObservation;
  readonly governor: GovernorState;
}> {
  const budget = createAugmentationBudgetMeter(plan, governor, runtime.nowMs, context.deadlineAtMs);
  const result = await admitDiagnosticReferences({
    hasGitMetadata: context.hasGitMetadata,
    plan,
    assistantReferents: input.assistantReferents,
    continuityReferentSource: input.continuityReferentSource,
    structuralFs: context.ringFs,
    requestContext: (preferredPaths) => {
      context.structuralContexts.preferCodeIntelligenceSources(preferredPaths);
      return context.structuralContexts.forLimits(GROUNDED_TRACE_SEARCH_LIMITS);
    },
    metadataInjectionReason: metadataInjectionReason(input, plan),
    scope: input.scope,
    query: input.query,
    searchScope: context.searchScope,
    fs: runtime.fs,
    nowMs: runtime.nowMs,
    deadlineAtMs: context.deadlineAtMs,
    signal: deps.signal,
    tryReserveSearchCall: budget.tryReserveSearchCall,
    onPathRejected: (scopePath): void => {
      runtime.rejectedExplicitPaths.add(scopePath);
    },
  });
  return { ...result, governor: budget.finish(governor).governor };
}

function withAdmittedExplicitPaths(
  rings: RingRunSummary,
  admission: ExplicitPathAdmission,
  input: OrchestratorInput,
  nowMs: () => number,
  hasGitMetadata: boolean,
): RingRunSummary {
  const fingerprint = selectedFileQueryFingerprint(input.query);
  return filterRejectedExplicitPaths(
    {
      ...rings,
      explicitAdmission: admission,
      atoms: [
        ...admission.selections
          .filter((selection) => !isExtractableConnectedDocumentPath(selection.path))
          .map((selection) =>
            selectedFileAtom(input.scope, selection.path, fingerprint, nowMs, selection.line),
          ),
        ...rings.atoms,
      ],
      omitted: [...rings.omitted, ...admission.omitted],
    },
    input.scope,
    nowMs(),
    hasGitMetadata,
  );
}

function filterRejectedExplicitPaths(
  rings: RingRunSummary,
  scope: SelectedScope,
  nowMs: number,
  hasGitMetadata: boolean,
): RingRunSummary {
  const admission = rings.explicitAdmission;
  if (admission === undefined || admission.observation.explicitPathAnchorCount === 0) return rings;
  const humanPaths = new Set(scope.kind === "files" ? scope.relativePaths : []);
  const generated = new Set(
    rings.atoms
      .filter(
        (atom) =>
          !humanPaths.has(atom.scopePath) &&
          !isOrdinaryFolderDocumentPath(atom.scopePath, hasGitMetadata) &&
          (isGeneratedArtifactPath(atom.scopePath) || isGeneratedRankingPath(atom.scopePath)),
      )
      .map((atom) => atom.scopePath),
  );
  const omitted = new Set(rings.omitted.map((entry) => entry.scopePath));
  const retainedOmissions = rings.omitted.filter(
    (entry) =>
      !humanPaths.has(entry.scopePath) ||
      (entry.reason !== "ignored" && entry.reason !== "generated"),
  );
  return {
    ...rings,
    atoms: rings.atoms.filter(
      (atom) =>
        humanPaths.has(atom.scopePath) ||
        (!admission.rejectedPaths.has(atom.scopePath) && !generated.has(atom.scopePath)),
    ),
    omitted: [
      ...retainedOmissions,
      ...[...generated]
        .filter((path) => !omitted.has(path))
        .map((scopePath) => ({
          scopePath,
          reason: "generated" as const,
          omittedAtMs: nowMs,
        })),
    ],
  };
}

// Which budget actually stopped the request is reported, not inferred: `readBudgetBlocked` and
// `elapsedBudgetBlocked` stay separate flags because both can be true at once and the completion
// status distinguishes them. Carried together so the reason and the two flags that describe it
// cannot drift apart across the two call sites that raise them.
interface BudgetExhaustedStop {
  readonly stopReason: string;
  readonly readBudgetBlocked: boolean;
  readonly elapsedBudgetBlocked: boolean;
}

async function emptyBudgetExhaustedRetrieval(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  governor: GovernorState,
  runtime: ConnectedContextRuntime,
  stop: BudgetExhaustedStop,
): Promise<ConnectedContextExecution> {
  runtime.progress.phase = "empty-pack-assembly";
  const stoppedGovernor = stop.elapsedBudgetBlocked
    ? applyUsage(governor, usageDelta({ elapsedMs: plan.budget.elapsedMsMax ?? 0 }))
    : governor;
  const pack = await assembleEmptyGroundedPack({
    input,
    deps,
    plan,
    governor: stoppedGovernor,
    nowMs: runtime.nowMs,
    stopReason: stop.stopReason,
  });
  throwIfCancelled(deps.signal);
  return connectedContextExecution(
    pack,
    plan,
    runtime.activity,
    stoppedRetrievalCompletion(stop.readBudgetBlocked, stop.elapsedBudgetBlocked, plan.rings),
    EMPTY_STRUCTURAL_DIAGNOSTICS,
    NOT_EVALUATED_WORKSPACE_INDEX_DIAGNOSTICS,
    runtime.workspaceIoActivity.diagnostics(),
  );
}

// #3347 P2: workspace detection is deadline/signal-guarded (see prepareLiveRetrievalContext) so a
// request that is already out of budget by the time detection runs stops mid-traversal instead of
// finishing an unbounded filesystem walk, rather than reaching ring retrieval on a workspace that
// was never actually resolved in time. Catching only around preparation — not the whole
// live-retrieval call — keeps this narrow: nothing past preparation uses the same deadline-guarded
// fs, so no later, unrelated deadline trip can be mistaken for this one. Fold the outcome into the
// SAME empty-pack, budget-exhausted result the caller's pre-flight elapsedMs check already produces,
// instead of letting a half-finished detection surface as an unhandled orchestrator error.
async function retrieveLiveOrDeadlineExhausted(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  governor: GovernorState,
  runtime: ConnectedContextRuntime,
): Promise<ConnectedContextExecution> {
  let liveContext: LiveRetrievalContext;
  try {
    liveContext = prepareLiveRetrievalContext(input, deps, plan, runtime);
  } catch (error) {
    if (!isMetadataTraversalDeadline(error)) throw error;
    return emptyBudgetExhaustedRetrieval(input, deps, plan, governor, runtime, {
      stopReason: "budget-exhausted on elapsedMs",
      readBudgetBlocked: false,
      elapsedBudgetBlocked: true,
    });
  }
  const observedContext = await withLiveWorktreeRecency(input, deps, plan, runtime, liveContext);
  throwIfCancelled(deps.signal);
  const observedGovernor = applyUsage(
    governor,
    usageDelta({ elapsedMs: observedContext.worktreeStatusDurationMs ?? 0 }),
  );
  return retrieveLiveConnectedContext(
    input,
    deps,
    plan,
    observedGovernor,
    runtime,
    observedContext,
  );
}

/** No source lookup is runnable; the accepted assessment uses the same validated empty assembler. */
async function unanchoredAssessmentRetrieval(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  runtime: ConnectedContextRuntime,
): Promise<ConnectedContextExecution> {
  runtime.progress.phase = "empty-pack-assembly";
  const { pack } = await assembleContextPack(
    {
      scope: input.scope,
      query: input.query,
      budget: plan.budget,
      atoms: [],
      ranked: [],
      omittedFromRanking: [],
      excerpts: new Map(),
    },
    assembleOptionsFor(deps, runtime.nowMs, false),
  );
  throwIfCancelled(deps.signal);
  return connectedContextExecution(
    pack,
    plan,
    runtime.activity,
    stoppedRetrievalCompletion(false, false, plan.rings),
    EMPTY_STRUCTURAL_DIAGNOSTICS,
    NOT_EVALUATED_WORKSPACE_INDEX_DIAGNOSTICS,
    runtime.workspaceIoActivity.diagnostics(),
  );
}

async function executeConnectedContextRetrieval(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  runtime: ConnectedContextRuntime,
): Promise<ConnectedContextExecution> {
  throwIfCancelled(deps.signal);
  runtime.progress.phase = "planning";
  const { plan, governor } = createGovernedRetrievalPlan(
    input,
    runtime.nowMs,
    runtime.progress,
    deps.ownAssessmentPolicy,
  );
  runtime.progress.plannedRingCount = plan.rings.length;
  deps.recordPlan?.(plan);
  throwIfCancelled(deps.signal);
  runtime.progress.phase = "workspace-admission";
  const admittedRuntime: ConnectedContextRuntime = {
    ...runtime,
    workspaceRoot: assertGroundedWorkspaceRootAllowed(runtime.fs, input.workspaceRoot, deps),
  };
  if (governor === undefined)
    return unanchoredAssessmentRetrieval(input, deps, plan, admittedRuntime);
  runtime.progress.phase = "budget-evaluation";
  const readBudgetBlock = readBudgetStopReason(plan.budget);
  const deadlineAtMs = explorationDeadlineAtMs(runtime.requestStartedAtMs, plan.budget);
  const elapsedBudgetBlock =
    runtime.nowMs() >= deadlineAtMs ? "budget-exhausted on elapsedMs" : undefined;
  const stopReason = readBudgetBlock ?? elapsedBudgetBlock;
  if (stopReason === undefined) {
    return retrieveLiveOrDeadlineExhausted(input, deps, plan, governor, admittedRuntime);
  }
  return emptyBudgetExhaustedRetrieval(input, deps, plan, governor, runtime, {
    stopReason,
    readBudgetBlocked: readBudgetBlock !== undefined,
    elapsedBudgetBlocked: elapsedBudgetBlock !== undefined,
  });
}

// Epic #532 — retrieval-only pipeline: the ready-governed plan, workspace detection, ring run,
// and pack assembly (the original steps 1–4) WITHOUT the model answer. `deps.answerer` is part of
// the shared deps type but is intentionally not invoked here; the multi-source path answers once
// over the merged packs rather than per source.
function assertGroundedWorkspaceRootAllowed(
  fs: WorkspaceFs,
  workspaceRoot: string,
  deps: Pick<OrchestratorDeps, "activityLog" | "correlationId">,
): string {
  try {
    return resolveRecordedWorkspaceRoot(fs, workspaceRoot, deps);
  } catch (error) {
    if (
      error instanceof PathDeniedError ||
      error instanceof WorkspaceNotFoundError ||
      error instanceof CancelledError
    ) {
      throw error;
    }
    if (!isExpectedWorkspaceRootFailure(error)) throw error;
    const unavailable = new WorkspaceNotFoundError(
      "The workspace root is unavailable.",
      workspaceRoot,
      [workspaceRoot],
    );
    unavailable.cause = error;
    throw unavailable;
  }
}

/**
 * The search scope of a connected folder exactly as retrieval builds it: the same root admission,
 * workspace detection and content policy. A model-driven read of that folder runs on this scope, so
 * it can reach nothing the automatic retrieval of the same turn could not.
 */
export function connectedContextSearchScope(
  scope: SelectedScope,
  fs: WorkspaceFs,
  deps: Pick<
    OrchestratorDeps,
    "detectWorkspace" | "contentRedaction" | "contentSecrets" | "activityLog" | "correlationId"
  >,
): SearchScope {
  const root = assertGroundedWorkspaceRootAllowed(fs, scope.workspaceRoot, deps);
  return buildSearchScope(scope, connectedContextDetector(deps)(root, fs));
}

function recordConnectedContextFailureOutcome(
  activity: ConnectedContextActivity,
  error: unknown,
  progress: ConnectedContextProgress,
): void {
  if (
    progress.phase === "planning" &&
    progress.plan !== undefined &&
    progress.plan.state !== "ready"
  )
    activity.clarification(progress.plan);
  else activity.failed(error, progress);
}

export async function retrieveConnectedContextPack(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
): Promise<RetrievalOnlyOutput> {
  const nowMs = deps.nowMs ?? Date.now;
  const requestStartedAtMs = nowMs();
  const activity = safeConnectedContextActivity(input, deps, nowMs, requestStartedAtMs);
  const progress: ConnectedContextProgress = {
    phase: "request-validation",
    plannedRingCount: 0,
  };
  activity.started();
  try {
    const workspaceIoActivity = requestScopedWorkspaceFs(
      input.workspaceFs ?? deps.fs ?? nodeWorkspaceFs,
      (error): void => {
        activity.failed(error, { ...progress, phase: "directory-cleanup" });
      },
    );
    progress.workspaceIoActivity = workspaceIoActivity;
    const execution = await executeConnectedContextRetrieval(input, deps, {
      fs: workspaceIoActivity.fs,
      workspaceRoot: input.workspaceRoot,
      detect: connectedContextDetector(deps),
      nowMs,
      activity,
      progress,
      workspaceIoActivity,
      requestStartedAtMs,
      rejectedExplicitPaths: new Set(),
    });
    activity.completed(execution);
    deps.onRetrieved?.(execution.output.pack);
    return execution.output;
  } catch (error) {
    // A queued iterator return may be waiting on an OS read that JavaScript cannot interrupt.
    // Publish the original failure now; the owned observer still records later cleanup failures.
    recordConnectedContextFailureOutcome(activity, error, progress);
    throw error;
  }
}

// Knowledge M1.2 (#2563): fetch the injected entailment stage's markers for the answer, or `[]`
// when no stage is injected (keeps runGroundedExploration under the complexity/LOC bound).
async function entailmentMarkersFor(
  deps: OrchestratorDeps,
  answerContent: string,
  pack: ConnectedContextPack,
  nowMs: number,
): Promise<readonly UncertaintyMarker[]> {
  return (await deps.entailmentStage?.evaluate(answerContent, [pack], nowMs)) ?? [];
}

function citationCoverageMarkerFor(
  answerContent: string,
  pack: ConnectedContextPack,
  nowMs: number,
  correlationId: string | undefined,
  metadata: CitationReconciliationMetadata,
): UncertaintyMarker | undefined {
  const reconciliation = reconcileAndLogInlineCitations(
    answerContent,
    buildPackCitationIndex([pack]),
    correlationId,
    metadata,
  );
  const unsupported = unsupportedCitationMarker(reconciliation.unsupported, nowMs);
  if (unsupported !== undefined || reconciliation.citedScopePaths.size > 0) return unsupported;
  return missingCitationMarkerFor(answerContent, nowMs, metadata.answerKind);
}

function exhaustedAnswerBudgetDimensions(
  answer: GroundedAnswerResult,
  pack: ConnectedContextPack,
  elapsedMs: number,
): readonly string[] {
  return [
    ...(pack.usage.modelOutputTokens + answer.usage.completionTokens >
    pack.budget.modelOutputTokensMax
      ? ["modelOutputTokens"]
      : []),
    ...(pack.budget.elapsedMsMax !== null && elapsedMs > pack.budget.elapsedMsMax
      ? ["elapsedMs"]
      : []),
  ];
}

async function groundedAnswerForPack(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  pack: ConnectedContextPack,
  declarationScopeIndexFor?: RetrievalOnlyOutput["declarationScopeIndexFor"],
  deadlineAtMs?: number,
  requiredEvidencePaths?: readonly string[],
  conversationOnly = false,
): Promise<GroundedAnswerResult> {
  const payload = await deps.answerer.answer(input.answerQuestion ?? input.query.text, pack, {
    modelInputTokensMax: Math.max(0, pack.budget.modelInputTokensMax - pack.usage.modelInputTokens),
    modelOutputTokensMax: Math.max(
      0,
      pack.budget.modelOutputTokensMax - pack.usage.modelOutputTokens,
    ),
    answerOnlyContextAvailable: input.answerOnlyContextAvailable,
    currentQuestion: input.currentQuestion ?? input.query.text,
    signal: deps.signal,
    deadlineAtMs,
    requiredEvidencePaths,
  });
  const normalized = normalizeGroundedAnswerPayload(payload);
  const answer = normalizeGroundedAnswerAssessment(
    normalized,
    deps.ownAssessmentPolicy ?? "disabled",
    deps.correlationId,
    input.currentQuestion ?? input.query.text,
    { ...connectedContextActivityIdentity(input), phase: "candidate" },
    conversationOnly && !packHasUsableEvidence(singleSentEvidencePack(normalized, pack)),
  );
  return validateSingleAnswerEvidence(
    answer,
    pack,
    input.currentQuestion ?? input.query.text,
    declarationScopeIndexFor?.(declaredInsufficiencyPaths(answer.content)),
  );
}

function answeredContextPack(
  pack: ConnectedContextPack,
  answer: GroundedAnswerResult,
  elapsedMs: number,
  markers: readonly UncertaintyMarker[],
  nowMs: number,
): ConnectedContextPack {
  const observed = withSentSelectionDiagnostics(pack, answer.sentEvidencePacks, nowMs);
  const exhausted = exhaustedAnswerBudgetDimensions(answer, pack, elapsedMs);
  return {
    ...observed,
    usage: {
      ...pack.usage,
      modelInputTokens: Math.min(
        pack.usage.modelInputTokens + answer.usage.promptTokens,
        pack.budget.modelInputTokensMax,
      ),
      modelOutputTokens: Math.min(
        pack.usage.modelOutputTokens + answer.usage.completionTokens,
        pack.budget.modelOutputTokensMax,
      ),
      elapsedMs: Math.min(
        Math.max(pack.usage.elapsedMs, elapsedMs),
        pack.budget.elapsedMsMax ?? Number.POSITIVE_INFINITY,
      ),
    },
    uncertainty: [
      ...answerApplicableUncertainty(observed.uncertainty, answer),
      ...(answer.noEvidence === true && !isGroundedAssessmentOnly(answer.content)
        ? [noEvidenceMarker(nowMs)]
        : []),
      ...(exhausted.length === 0 ? [] : [answerBudgetClipped(exhausted, nowMs)]),
      ...(answer.finishReason === "length" ? [incompleteAnswerMarker(nowMs)] : []),
      ...markers,
    ],
  };
}

function answerApplicableUncertainty(
  markers: readonly UncertaintyMarker[],
  answer: GroundedAnswerResult,
): readonly UncertaintyMarker[] {
  // The retrieval's own "nothing found" does not hold once a folder tool read supplied lines.
  const applicable = uncertaintyForSentEvidence(markers, answer.sentEvidencePacks);
  if (!isGroundedAssessmentOnly(answer.content)) return applicable;
  return applicable.filter(
    (marker) => marker.kind !== "no-evidence" && marker.kind !== "low-confidence-selection",
  );
}

interface RefinedGroundedAnswer extends GroundedRepairResult {
  readonly pack: ConnectedContextPack;
  readonly followUp: FollowUpObservation;
}

/** Plural callers reuse the exact retrieval identity of each actual folder pack. */
export function logGroundedAnswerForPack(
  pack: ConnectedContextPack,
  answer: GroundedAnswerResult,
  repairDisposition: CitationRepairDisposition,
  correlationId: string | undefined,
  failure?: unknown,
  ownAssessmentPolicy?: OwnAssessmentPolicy,
): void {
  const identity = connectedContextActivityIdentity({
    scope: pack.scope,
    query: pack.query,
    workspaceRoot: pack.scope.workspaceRoot,
  });
  logAcceptedGroundedAssessment(answer, ownAssessmentPolicy, correlationId, identity);
  logGroundedAnswerActivity(correlationId, {
    ...identity,
    answer,
    repairDisposition,
    failure,
    followUp: {
      passCount: 0,
      admittedPathCount: 0,
      trigger: "none",
      outcome: "not-needed",
      firstDeclarations: [],
    },
  });
}

function logAcceptedGroundedAssessment(
  answer: GroundedAnswerResult,
  policy: OwnAssessmentPolicy | undefined,
  correlationId: string | undefined,
  identity: AnswerAssessmentIdentity,
): void {
  if (policy === undefined) return;
  const { grounded, assessment, neutralized } = splitOwnAssessmentForPolicy(answer.content, policy);
  logAnswerAssessment({ policy, sourceBacked: grounded, assessment, neutralized }, correlationId, {
    ...identity,
    phase: "accepted-final",
  });
}

async function refinedGroundedAnswer(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  pack: ConnectedContextPack,
  start: number,
  nowMs: () => number,
  declarationScopeIndexFor?: RetrievalOnlyOutput["declarationScopeIndexFor"],
  conversationOnly = false,
): Promise<RefinedGroundedAnswer> {
  const deadlineAtMs = explorationDeadlineAtMs(start, pack.budget);
  const initial = await groundedAnswerForPack(
    input,
    deps,
    pack,
    declarationScopeIndexFor,
    deadlineAtMs,
    undefined,
    conversationOnly,
  );
  if (initial.answerKind === "insufficiency")
    citationCoverageMarkerFor(
      initial.content,
      singleSentEvidencePack(initial, pack),
      nowMs(),
      deps.correlationId,
      citationObservation(input, initial),
    );
  const followUp = await followUpAnswerForPack(input, deps, pack, initial, deadlineAtMs, nowMs);
  const repairContext = {
    answer: followUp.answer,
    pack: followUp.pack,
    deps,
    nowMs,
    question: input.answerQuestion ?? input.query.text,
    deadlineAtMs,
  };
  const repair =
    followUp.observation.passCount === 1
      ? { answer: followUp.answer, disposition: "not-needed" as const }
      : await repairGroundedAnswer(repairContext);
  return {
    ...repair,
    ...(followUp.failure === undefined ? {} : { failure: followUp.failure }),
    pack: followUp.pack,
    followUp: followUp.observation,
    answer: observeGroundedCitationBehaviour({ ...repairContext, answer: repair.answer }),
  };
}

function followUpAnswerForPack(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  pack: ConnectedContextPack,
  initial: GroundedAnswerResult,
  deadlineAtMs: number,
  nowMs: () => number,
): Promise<FollowUpResult> {
  return followUpGroundedAnswer({
    input,
    deps,
    pack,
    initial,
    deadlineAtMs,
    nowMs,
    retrieve: (next) => retrieveConnectedContextPack(next, deps),
    answer: (next, retrieved, requiredEvidencePaths) =>
      groundedAnswerForPack(
        next,
        deps,
        retrieved.pack,
        retrieved.declarationScopeIndexFor,
        deadlineAtMs,
        requiredEvidencePaths,
      ),
  });
}

async function answerWithAvailableContext(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  pack: ConnectedContextPack,
  plan: OrchestratorOutput["plan"],
  start: number,
  nowMs: () => number,
  declarationScopeIndexFor?: RetrievalOnlyOutput["declarationScopeIndexFor"],
): Promise<OrchestratorOutput> {
  const repair = await refinedGroundedAnswer(
    input,
    deps,
    pack,
    start,
    nowMs,
    declarationScopeIndexFor,
    plan?.targetDecision?.conversationOnly === true,
  );
  const answer = {
    ...repair.answer,
    noEvidence: !packHasUsableEvidence(singleSentEvidencePack(repair.answer, repair.pack)),
  };
  logAcceptedGroundedAssessment(
    answer,
    deps.ownAssessmentPolicy,
    deps.correlationId,
    connectedContextActivityIdentity(input),
  );
  logGroundedAnswerActivity(deps.correlationId, {
    ...connectedContextActivityIdentity(input),
    answer,
    followUp: repair.followUp,
    repairDisposition: repair.disposition,
    configuration: deps.followUpConfigurationDisposition,
    failure: repair.failure,
  });
  const elapsedMs = Math.max(0, nowMs() - start);
  const markers = await refinementMarkers(input, deps, repair, nowMs);
  return {
    pack: answeredContextPack(repair.pack, answer, elapsedMs, markers, nowMs()),
    assistantContent: answer.content,
    elapsedMs,
    modelInvoked: answer.modelInvoked ?? true,
    ...answerEvidenceFields(answer),
    citationRepairDisposition: repair.disposition,
    followUp: repair.followUp,
    ...(plan === undefined ? {} : { plan }),
  };
}

async function refinementMarkers(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  repair: RefinedGroundedAnswer,
  nowMs: () => number,
): Promise<readonly UncertaintyMarker[]> {
  const answer = repair.answer;
  const sentPack = singleSentEvidencePack(answer, repair.pack);
  const unsupportedMarker = citationCoverageMarkerFor(
    answer.content,
    sentPack,
    nowMs(),
    deps.correlationId,
    {
      ...citationObservation(input, answer),
      followUpPass: repair.followUp.passCount,
      citationRepairDisposition: repair.disposition,
    },
  );
  const entailmentMarkers =
    answer.modelInvoked === false
      ? []
      : await entailmentMarkersFor(deps, answer.content, sentPack, nowMs());
  return [...(unsupportedMarker === undefined ? [] : [unsupportedMarker]), ...entailmentMarkers];
}

export async function runGroundedExploration(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
): Promise<OrchestratorOutput> {
  // AC5 (#532): the single-source path measures its OWN total wall time (retrieval + answer) so the
  // observable elapsedMs is byte-identical to before this split. The retrieval-only elapsed returned
  // by retrieveConnectedContextPack is deliberately discarded here.
  const nowMs = deps.nowMs ?? Date.now;
  const start = nowMs();
  const requestDeps = {
    ...deps,
    worktreeRecencySnapshot: deps.worktreeRecencySnapshot ?? createWorktreeRecencySnapshot(),
  };
  const { pack, plan, declarationScopeIndexFor } = await retrieveConnectedContextPack(
    input,
    requestDeps,
  );
  // GEN-AI-GROUNDING-002/-003 (RB-4): abstain BEFORE the model call when the assembled pack carries
  // no usable evidence. The local-knowledge and hybrid paths already short-circuit here; the folder
  // path must too, so the model is never asked to answer confidently over zero evidence and no
  // hallucinated answer is persisted as grounded. The `no-evidence` uncertainty marker is already on
  // the pack (assemblePackFromReads adds it when excerpts are empty).
  const sourceEvidenceAvailable = packHasUsableEvidence(pack);
  if (
    !sourceEvidenceAvailable &&
    input.answerOnlyContextAvailable !== true &&
    deps.ownAssessmentPolicy !== "allowed"
  ) {
    const elapsedMs = Math.max(0, nowMs() - start);
    return {
      pack,
      assistantContent: connectedSearchNoEvidenceAnswer(input.currentQuestion ?? input.query.text),
      elapsedMs,
      plan,
      noEvidence: true,
    };
  }
  return answerWithAvailableContext(
    input,
    requestDeps,
    pack,
    plan,
    start,
    nowMs,
    declarationScopeIndexFor,
  );
}

// Re-export DEFAULT_SEARCH_LIMITS for parity with #179 callers that import limits via the
// orchestrator. Keeps `grounded-qa.ts` from needing a second workspace import path.
export { DEFAULT_SEARCH_LIMITS };

function answerEvidenceFields(
  answer: GroundedAnswerResult,
): Pick<
  OrchestratorOutput,
  | "citationBehaviour"
  | "promptContext"
  | "noEvidence"
  | "answerKind"
  | "insufficiencyDeclarations"
  | "insufficiencyObservation"
  | "sentEvidencePacks"
  | "filesInPrompt"
  | "completedSynthesisCallCount"
> {
  return {
    ...(answer.citationBehaviour === undefined
      ? {}
      : { citationBehaviour: answer.citationBehaviour }),
    ...(answer.promptContext === undefined ? {} : { promptContext: answer.promptContext }),
    ...(answer.noEvidence === true ? { noEvidence: true } : {}),
    ...(answer.answerKind === undefined ? {} : { answerKind: answer.answerKind }),
    ...(answer.insufficiencyDeclarations === undefined
      ? {}
      : { insufficiencyDeclarations: answer.insufficiencyDeclarations }),
    ...(answer.insufficiencyObservation === undefined
      ? {}
      : { insufficiencyObservation: answer.insufficiencyObservation }),
    ...(answer.sentEvidencePacks === undefined
      ? {}
      : { sentEvidencePacks: answer.sentEvidencePacks }),
    ...(answer.filesInPrompt === undefined ? {} : { filesInPrompt: answer.filesInPrompt }),
    ...(answer.completedSynthesisCallCount === undefined
      ? {}
      : { completedSynthesisCallCount: answer.completedSynthesisCallCount }),
  };
}

function citationObservation(
  input: OrchestratorInput,
  answer: GroundedAnswerResult,
): CitationReconciliationMetadata {
  const identity = connectedContextActivityIdentity(input);
  const observation = answer.insufficiencyObservation;
  return {
    scopeIdentitySha256: identity.scopeIdentitySha256,
    queryIdentitySha256: identity.queryIdentitySha256,
    answerKind: answer.answerKind,
    followUpPass: 0,
    insufficiencyDeclaredCount: observation?.declaredCount ?? 0,
    declaredInScopeCount: observation?.inScopeCount ?? 0,
    declaredUnreadInScopeCount: observation?.unreadInScopeCount ?? 0,
    declaredNotInScopeCount: observation?.notInScopeCount ?? 0,
  };
}

async function withLiveWorktreeRecency(
  input: OrchestratorInput,
  deps: OrchestratorDeps,
  plan: ExplorationPlan,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): Promise<LiveRetrievalContext> {
  const startedAtMs = runtime.nowMs();
  const observe = deps.worktreeRecencySnapshot ?? observeWorktreeRecency;
  const worktreeRecency = await observe({
    scope: input.scope,
    searchScope: context.searchScope,
    workspaceKind: context.hasGitMetadata ? "git-repository" : "directory",
    fs: runtime.fs,
    nowMs: runtime.nowMs,
    deadlineAtMs: context.deadlineAtMs,
    observationAllowed: plan.budget.searchCallsMax > 0,
    signal: deps.signal,
    gitRunner: deps.worktreeGitRunner,
    // Activity setup already captured this port safely. Re-reading a hostile dependency getter
    // would turn a recorded logging failure into a retrieval failure.
    activityLog: runtime.activity.sink,
    diagnostics: deps.diagnostics,
    correlationId: deps.correlationId,
  });
  return {
    ...context,
    worktreeRecency,
    worktreeStatusDurationMs: Math.max(0, Math.floor(runtime.nowMs() - startedAtMs)),
  };
}

function worktreeActivityExtra(
  status: ConnectedContextCompletionStatus,
): Partial<ActivityLogFields<typeof SEARCH_CONNECTED_CONTEXT_SELECTION_DETAILS_OPERATION>> {
  const recency = status.worktreeRecency;
  if (recency === undefined) return {};
  return {
    worktreeStatusDisposition: recency.observation.worktreeStatusDisposition,
    worktreeStatusDurationMs: status.worktreeStatusDurationMs ?? 0,
    recentPathHintCount: recency.paths.length,
    recentPathHitCount: status.recentPathHitCount ?? 0,
    worktreeObservedFileCount: recency.observation.worktreeObservedFileCount,
    worktreeDeletedFileCount: recency.observation.worktreeDeletedFileCount,
  };
}

function liveWorktreeCompletion(
  context: LiveRetrievalContext,
  pack: ConnectedContextPack,
): Pick<
  ConnectedContextCompletionStatus,
  "worktreeRecency" | "recentPathHitCount" | "worktreeStatusDurationMs"
> {
  const paths = new Set(context.worktreeRecency?.paths.map((path) => path.path));
  return {
    worktreeRecency: context.worktreeRecency,
    worktreeStatusDurationMs: context.worktreeStatusDurationMs,
    recentPathHitCount: pack.files.filter((file) => paths.has(file.scopePath)).length,
  };
}

function semanticProviderResolver(
  inputs: SearchInputs,
  grant: SemanticRefreshUsageGrant,
): () => SemanticSearchProvider | undefined {
  let resolved = false;
  let provider: SemanticSearchProvider | undefined;
  return (): SemanticSearchProvider | undefined => {
    if (!resolved) {
      provider =
        inputs.repoSemanticSearchProviderFor === undefined
          ? inputs.repoSemanticSearchProvider
          : inputs.repoSemanticSearchProviderFor(grant);
      resolved = true;
    }
    return provider;
  };
}

function groundedSemanticProviderFactory(
  deps: OrchestratorDeps,
  runtime: ConnectedContextRuntime,
  context: LiveRetrievalContext,
): SearchInputs["repoSemanticSearchProviderFor"] {
  const factory = deps.repoSemanticSearchProviderFor;
  if (factory === undefined) return undefined;
  return (tryReserveRefreshUsage): SemanticSearchProvider | undefined => {
    const request: GroundedSemanticRequest = {
      fs: context.ringFs,
      nowMs: runtime.nowMs,
      deadlineAtMs: context.deadlineAtMs,
      signal: deps.signal,
      correlationId: deps.correlationId,
      tryReserveRefreshUsage,
      observeSemanticFreshness: (observation): void => {
        runtime.progress.semanticFreshness ??= [];
        runtime.progress.semanticFreshness.push(observation);
      },
    };
    return factory(request);
  };
}

function semanticProviderUnavailable(inputs: SearchInputs): boolean {
  return (
    semanticProviderAllowed(inputs) ||
    (inputs.repoSemanticSearchProvider === undefined &&
      inputs.repoSemanticSearchProviderFor === undefined)
  );
}
