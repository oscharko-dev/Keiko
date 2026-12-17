// Public barrel for the repository-context & workspace-access layer (ADR-0005). The only
// boundary-checked file-read seam is `readWorkspaceFile` (lexical containment + symlink
// realpath gate + size cap + redaction). The Node-backed `nodeWorkspaceFs` adapter is kept on
// the package's internal subpath so the public barrel exposes safe operations and injectable port
// types, not a parallel raw read path.
//
// The editor lane's UNREDACTED read of the same guard chain lives behind the separate
// `./internal/editor-read` subpath (see `editorRead.ts`) precisely so it cannot be picked up from
// here by accident: every consumer of this barrel gets redacted bytes.

export type {
  AuditEntry,
  AuditSummary,
  ContextEntry,
  ContextEntrySummary,
  ContextPack,
  ContextPackSummary,
  ContextRequest,
  DiscoveredFile,
  DiscoveryOptions,
  DiscoveryStats,
  WorkspacePathDiscoveryMode,
  WorkspacePathDiscoveryRequest,
  WorkspacePathDiscoveryEntry,
  WorkspacePathDiscoveryTruncationReason,
  WorkspacePathDiscoveryStats,
  WorkspacePathDiscoveryResult,
  FileContent,
  ReadOptions,
  SelectionReason,
  TestFramework,
  WorkspaceInfo,
  WorkspaceLanguage,
  WorkspacePathCase,
  WorkspaceSummary,
} from "./types.js";

export {
  DEFAULT_CONTEXT_REQUEST,
  DEFAULT_DISCOVERY_OPTIONS,
  DEFAULT_READ_OPTIONS,
  SELECTION_REASON_PRIORITY,
  WORKSPACE_LANGUAGES,
  WORKSPACE_PATH_DISCOVERY_MODES,
  WORKSPACE_PATH_DISCOVERY_LIMITS,
  WORKSPACE_PATH_DISCOVERY_TRUNCATION_REASONS,
} from "./types.js";

export {
  FileTooLargeError,
  PathDeniedError,
  PathEscapeError,
  RepoSearchInvalidQueryError,
  RepoSearchInvalidRangeError,
  RepoSearchUnsupportedFileError,
  WORKSPACE_CODES,
  WorkspaceError,
  WorkspaceNotFoundError,
  WorkspaceReadError,
  type WorkspaceCode,
} from "./errors.js";

export { type WorkspaceDirEntry, type WorkspaceFs, type WorkspaceStat } from "./fs.js";

export { isWithinWorkspace, resolveWithinWorkspace } from "./paths.js";

export {
  assertContainedRealPath,
  boundWorkspaceFs,
  containedRealPathInfo,
  resolveExistingAllowedWorkspaceRealRoot,
} from "./realpath.js";

export {
  compileIgnore,
  compileWorkspaceIgnore,
  DEFAULT_DENY_PATTERNS,
  isCredentialNamedSegment,
  isDenied,
  isIgnored,
  isRepositoryClaudeSkillPath,
  type IgnoreMatcher,
} from "./ignore.js";

export { isSystemNoiseEntry, isWindowsDriveRoot } from "./systemNoise.js";

export { detectWorkspace, detectWorkspaceAt } from "./detect.js";

export { isCaseInsensitivePathCase, platformPathCase, workspacePathCase } from "./pathCase.js";

export {
  discoverFiles,
  discoverWithStats,
  discoverWithStatsAsync,
  readWorkspaceFile,
  type DiscoveryResult,
} from "./discovery.js";

export {
  discoverWorkspacePaths,
  isDocumentBasenameShorthand,
  matchesDocumentBasenameStem,
} from "./workspacePathDiscovery.js";
export {
  executionControlledWorkspaceFs,
  StructuralExecutionStoppedError,
  type StructuralExecutionControl,
} from "./structuralExecution.js";

export { lexicalRetrievalStrategy, type RankedFile, type RetrievalStrategy } from "./retrieval.js";

export {
  buildContextPack,
  buildContextPackFromFiles,
  selectScoredTextByByteBudget,
  type ContextPackDeps,
  type ScoredTextBudgetResult,
  type ScoredTextBudgetSelection,
} from "./contextPack.js";

export { buildWorkspaceSummary, summarizeForAudit } from "./summary.js";

// ─── Repository search facade (Issue #179 / Epic #177) ──────────────────────
export type {
  SearchScope,
  SearchLimits,
  SearchResult,
  ReadExcerptRequest,
  ReadExcerptResult,
} from "./repoSearch.js";
export { DEFAULT_SEARCH_LIMITS, searchText, findFiles, readExcerpt } from "./repoSearch.js";
export type {
  ConnectedDocumentRead,
  ConnectedFolderDocuments,
  ScopeDocumentSearch,
} from "./connectedFolderDocuments.js";
export {
  connectedDocumentLines,
  rankConnectedDocumentLines,
  searchScopeDocuments,
} from "./connectedFolderDocuments.js";
export type {
  ConnectedFolderToolBudget,
  ConnectedFolderToolBudgetLimits,
  ConnectedFolderToolOptions,
  ConnectedFolderToolUsage,
} from "./connectedFolderTool.js";
export {
  createConnectedFolderToolBudget,
  executeConnectedFolderToolRequest,
} from "./connectedFolderTool.js";
export type {
  CandidateBucket,
  RankedCandidateDiagnostic,
  SearchDiagnostics,
  SearchHints,
  SearchIntent,
  SearchPolicy,
  SearchPolicyMode,
} from "./repoSearchPolicy.js";
export {
  candidateBucketForPath,
  hasSymbolRelationshipQuery,
  hasRecursiveTraversalQuery,
  SYMBOL_RELATION_TERMS,
} from "./repoSearchPolicy.js";
export {
  containsNumberedCompoundQueryTerm,
  isNumberedCompoundQueryTerm,
} from "./repoSearchQueryTerms.js";
export { requestedSourceInspectionExtensions } from "./repoSearchSourceInspection.js";
export type {
  SemanticFusionSignals,
  SemanticSearchDocument,
  SemanticSearchInput,
  SemanticSearchMatch,
  SemanticSearchProvider,
} from "./repoSearchSemantic.js";
export {
  fuseLexicalAndSemanticRanks,
  SEMANTIC_RRF_K,
  SEMANTIC_SEARCH_TOOL_PREFIX,
  semanticSearchTool,
} from "./repoSearchSemantic.js";
export type {
  FileWorkspaceIndexStoreOptions,
  PreparedWorkspaceIndexEntry,
  WorkspaceIndexPreparationReport,
  PreparedWorkspaceIndexSnapshot,
  WorkspaceIndex,
  WorkspaceIndexCandidateSet,
  WorkspaceIndexDiscoveredFile,
  WorkspaceIndexDiscoverySnapshot,
  WorkspaceIndexRecord,
  WorkspaceIndexRecordKind,
  WorkspaceIndexScopeKey,
  WorkspaceIndexSnapshot,
  WorkspaceIndexStore,
  TurnScopedWorkspaceIndex,
  TurnScopedWorkspaceIndexFlush,
  TurnScopedWorkspaceIndexUsage,
} from "./workspaceIndex.js";
export {
  WORKSPACE_INDEX_SNAPSHOT_VERSION,
  buildWorkspaceIndexScopeKey,
  buildWorkspaceIndexSnapshot,
  createFileWorkspaceIndexStore,
  createInMemoryWorkspaceIndexStore,
  createTurnScopedWorkspaceIndex,
  createWorkspaceIndex,
  prepareWorkspaceIndexSnapshot,
  workspaceIndexCandidateSet,
} from "./workspaceIndex.js";

// ─── Language / build-system ecosystem registry (enterprise retrieval, Milestone 1) ──
export {
  allRegisteredFilePatterns,
  canonicalMetadataEcosystem,
  CANONICAL_MANIFEST_BASENAMES,
  ECOSYSTEMS,
  ecosystemMetadataIntentPatterns,
  ecosystemTechnicalPhrases,
  isCanonicalMetadataFile,
  isEcosystemLockfile,
  isEcosystemSourceFile,
  isGeneratedArtifactPath,
  ecosystemPackageBoundary,
  ecosystemStructureProfiles,
  workspaceLanguageForEcosystem,
  workspaceLanguageForPath,
} from "./ecosystems.js";
export type {
  Ecosystem,
  EcosystemId,
  EcosystemPackageBoundary,
  EcosystemPattern,
  EcosystemPhrase,
  EcosystemStructureAvailabilityContext,
  EcosystemStructureCapability,
  EcosystemStructureExtractor,
  EcosystemStructureExtractorContext,
  EcosystemStructureProfile,
  EcosystemVersionDeclaration,
} from "./ecosystems.js";
export { decodeXmlEntities } from "./xmlEntities.js";
export {
  decodeHTML as decodeHtmlEntities,
  decodeHTMLAttribute as decodeHtmlAttributeEntities,
} from "entities";
export { decodeTextFileBytes, looksBinary, DEFAULT_BINARY_PROBE } from "./binaryDetect.js";
export type { BinaryProbeOptions } from "./binaryDetect.js";
export {
  evidenceAtomStableId,
  connectedContextPackStableId,
  fileContentHash,
  hashExcerptContent,
  importEdgeStableId,
  MAX_HASH_FILE_BYTES,
  symbolGraphRecordStableId,
} from "./stableId.js";
export type { ImportEdgeStableIdInput, SymbolGraphRecordStableIdInput } from "./stableId.js";

// ─── Structural adapters (Issue #180 / Epic #177) ──────────────────────────
//
// These root exports are a stable compatibility contract through the public product barrel.
// The TypeScript compiler itself remains lazy in codeIntelligence.ts, so importing this barrel
// does not pay the compiler startup cost unless a code-intelligence value is actually used.
export type {
  AdapterError,
  RunAllResult,
  StructuralAdapter,
  StructuralCoverageDiagnostics,
  StructuralAdapterDeps,
  StructuralAdapterRegistry,
  StructuralAdapterRegistryOptions,
  StructuralParserCoverage,
} from "./structuralAdapters.js";
export {
  createDefaultStructuralRegistry,
  createEcosystemStructureAdapters,
  runStructuralAdapters,
} from "./structuralAdapters.js";
export type {
  ImportEdgeKind,
  ImportGraph,
  ImportGraphTraversalOptions,
  ImportResolutionKind,
  ImportSpecifierHit,
  ResolvedImportEdge,
} from "./importGraphEdges.js";
export {
  buildImportGraph,
  collectImportSpecifiers,
  importsFromSource,
  importersForTarget,
} from "./importGraphEdges.js";
export type {
  EndpointClientCallContract,
  EndpointClientKind,
  EndpointContractDiagnostics,
  EndpointContractGraph,
  EndpointContractLink,
  EndpointDtoEvidence,
  EndpointDtoShape,
  EndpointHttpMethod,
  EndpointRouteContract,
  EndpointServerFramework,
} from "./endpointContracts.js";
export {
  buildEndpointContractGraph,
  endpointContractAdapter,
  normalizeEndpointPath,
} from "./endpointContracts.js";
export type {
  SymbolDefinitionKind,
  SymbolGraph,
  SymbolGraphDiagnostics,
  SymbolGraphRecord,
  SymbolGraphRecordKind,
} from "./symbolGraph.js";
export {
  buildSymbolGraph,
  callsToSymbol,
  definitionsForSymbol,
  referencesForSymbol,
  symbolGraphAdapter,
} from "./symbolGraph.js";
export type {
  FollowSymbolTrace,
  FollowSymbolTraceDiagnostics,
  FollowSymbolTraceRecord,
  FollowSymbolTraceRelation,
  FollowSymbolTraceRequest,
} from "./followSymbolTrace.js";
export { followSymbolTrace } from "./followSymbolTrace.js";
export { testSourcePairingAdapter } from "./testSourcePairing.js";
export { importGraphAdapter } from "./importGraph.js";
export { gitHistoryAdapter } from "./gitHistory.js";

// The explicit subpath remains available for consumers that want to depend only on this feature,
// but the documented root aliases are retained for product-package compatibility.
export {
  buildCodeIntelligenceIndex,
  lookupCodeIntelligenceAtoms,
  queryCodeIntelligenceIndex,
  type ApiContractEdge,
  type ApiEndpoint,
  type CodeCallEdge,
  type CodeImportEdge,
  type CodeIntelligenceIndex,
  type CodeLanguage,
  type CodeParserCoverage,
  type CodeParserKind,
  type CodeReferenceEdge,
  type CodeSymbol,
  type CodeSymbolKind,
  type DtoContractEdge,
} from "./codeIntelligence.js";

export { KEIKO_WORKSPACE_VERSION } from "./version.js";

// ─── Safe document context extraction (Issue #148 / Epic #142) ─────────────────
export type {
  DocumentExtractionBudget,
  DocumentExtractionFailure,
  DocumentExtractionResult,
  ExtractedDocumentContext,
} from "./document-extraction.js";
export {
  MAX_EXTRACTED_BYTES,
  MAX_TOTAL_EXTRACTED_BYTES,
  SUPPORTED_MIME_LITERALS,
  SUPPORTED_MIME_PREFIXES,
  extractDocumentContext,
} from "./document-extraction.js";

export {
  withoutQueryPresentationInstructions,
  skipPresentationWhitespace,
  presentationTokenEnd,
  spacedPresentationTokenEnd,
} from "./repoSearchPresentation.js";
export {
  mapUnquotedRepositoryFilePaths,
  normalizeUnquotedFilePathToken,
} from "./repoSearchQueryPaths.js";

export { hasSourceAdviceAttribution, isSourceAdviceNoun } from "./repoSearchSourceDescriptors.js";
