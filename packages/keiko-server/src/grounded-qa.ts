import { withGitHubPodReadRule } from "./github/chatSourceNotice.js";
import { githubChatReviewRequest, type GitHubChatReviewRequest } from "./github/reviewIntent.js";
import { browserChatMessages } from "./chat-message-projection.js";
import { withToolResultsAsSource } from "./chat-tool-turn-ending.js";
import {
  type ParsedDesktopChatSend,
  buildCanonicalTurnMemoryResult,
  buildMemoryResult,
  catalogDispatchErrorResult,
  chatClosedResult,
  parseChatTurnAdmission,
  parseMemoryRequest,
  logChatRejection,
  rememberRequestRefusedIn,
  runPostCommitCanonicalTurnMemorySideEffects,
  type CanonicalTurnMemoryRequest,
  type ParsedConversationMemoryRequest,
} from "./chat-handlers.js";
import { memoryOffRememberNoticeFor, withMemoryPromptAdmission } from "./memory-turn-enablement.js";
import { chatToolTurnCancellationSignal, prepareScopedChatToolTurn } from "./chat-tool-runtime.js";
import { connectedFolderConfigurationDigest } from "./connected-folder-chat-authority.js";
import type { ConnectedFolderToolSource } from "./connected-folder-chat-turn.js";
import { answerEvidencePacks } from "./connected-folder-tool-evidence.js";
import { CatalogDispatchFault } from "./tool-catalog/catalogToolErrors.js";
import { chatAuthenticationInterruption } from "./chat-authentication-interruption.js";
import {
  assertCitationRepairTurnActive,
  callGroundedSynthesisModel,
  sentEvidenceSources,
  type GroundedSynthesisPurpose,
  requiresObservedToolResult,
} from "./grounded-plural-synthesis.js";
import {
  deploymentContentPolicy,
  currentContentRedactor,
  withChatContentPolicy,
} from "./content-redactor.js";
import { withChatOutageWindow } from "./chat-model-wait.js";
import { bufferedChatRequestDeps } from "./chat-buffered-model-status.js";
import { withChatTurnBrowserSession } from "./chat-browser-session-authority.js";
import { releaseSourceDeliveryReporter } from "./chat-source-delivery-store.js";
import { folderDeliveryObserver, withSourceDeliveryRequest } from "./chat-source-delivery.js";
import { promptFitRedactor } from "./grounded-prompt-redactor.js";
import {
  parseExpectedSkillSelectionRevision,
  markdownSkillSelectionRefusal,
} from "./markdown-skill-selection-admission.js";
import { withMarkdownSkillAdmission } from "./markdown-skill-admission.js";
import {
  markdownSkillPromptUsage,
  markdownSkillCompactionReserve,
  withMarkdownSkillInstructions,
} from "./markdown-skill-prompt.js";
import { connectedFollowUpConfiguration } from "./grounded-answer-activity.js";
import { withContextualHintConfidence } from "./grounded-selection-quality.js";
import {
  logGroundedPromptSelection,
  logChatResponseMessage,
  type ChatResponseMemoryActivity,
  memorySelectionLogFields,
} from "./chat-activity.js";
import {
  citationBehaviourFor,
  citationBehaviourObserverFor,
} from "./grounded-citation-capability.js";
import { buildCitationRepairPrompt } from "./grounded-citation-repair.js";
import {
  containsNumberedCompoundQueryTerm,
  evidenceAtomStableId,
  isNumberedCompoundQueryTerm,
  isDenied,
  PathDeniedError,
  RepoSearchInvalidQueryError,
  RepoSearchInvalidRangeError,
  RepoSearchUnsupportedFileError,
  WorkspaceNotFoundError,
  WorkspaceError,
  type WorkspaceFs,
} from "@oscharko-dev/keiko-workspace";
import {
  assistantReferenceExcerptIds,
  type AssistantRetrievalReference,
} from "./grounded-assistant-referents.js";
import {
  caughtGroundedPackValidation,
  inspectGroundedPack,
  recordGroundedPackValidation,
  GROUNDED_PACK_VALIDATION_MESSAGE,
} from "./grounded-pack-validation.js";
import {
  deriveChatGroundingScopeIdentity,
  parseExpectedGroundingScopeIdentity,
} from "./store/chat-grounding-scope-identity.js";
import { withAdoptedContextWindowRetry } from "./gateway-context-window.js";
import { sentPromptContext, type SentGroundedPrompt } from "./grounded-prompt-context.js";
import { compactCurrentChatPrompt } from "./chat-prompt-compaction.js";
import {
  groundedConversationContinuity,
  recentGroundedHistoryReserve,
  type GroundedConversationContinuity,
} from "./grounded-conversation-continuity.js";
import { persistChatCompactionEvidence } from "./chat-compaction-evidence.js";
import {
  fitGroundedHistory,
  groundedTurnOverhead,
  type GroundedHistoryPlan,
} from "./grounded-history-fit.js";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
// BFF route POST /api/chats/messages/grounded (Issue #185 / Epic #177). Composes the
// orchestrator's pure pipeline with the UiStore so a single HTTP round trip persists both
// the user question and the assistant answer alongside a redacted citation projection.
// All path validation runs in the composed layers; this module only validates wire-shape
// inputs (chatId + content) and enforces that the chat carries a connected scope.

import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { basename } from "node:path";
import {
  CancelledError,
  CallerDeadlineError,
  ContextOverflowError,
  CallerAttemptAdmissionError,
  GatewayError,
  ProviderError,
  findCapability,
  findConfiguredCapability,
  resolveCostClass,
  type ChatMessage as GatewayChatMessage,
  type ModelCapability,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  type RetrievalIntent,
  DEFAULT_LEXICAL_MATCH_LIMIT,
  extractAnchors,
  type SearchAnchor,
} from "@oscharko-dev/keiko-workflows";
import {
  persistConnectedContextEvidence,
  type ConnectedContextEvidenceInput,
} from "@oscharko-dev/keiko-evidence";
import { redact } from "@oscharko-dev/keiko-security";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  type ContinuityReferentSource,
  connectedContextOmittedCount,
  connectedContextOmittedCounts,
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  DEFAULT_EXPLORATION_BUDGET,
  hasSemanticContext,
  isValidScopePath,
  type ConnectedContextPack,
  type ContextExcerpt,
  type EvidenceAtom,
  type ExplorationBudget,
  type RetrievalQuery,
  type SelectedScope,
} from "@oscharko-dev/keiko-contracts/connected-context";
import {
  type MarkdownSkillDocument,
  buildGroundedAnswerContextPackSummary,
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  type ConversationMemoryResultWire,
  type ChatDraftSubmission,
  type GroundedAnswer,
  type GroundedAnswerContextPackSummary,
  type GroundedEvidenceCitation,
  type GroundedUncertainty,
  type GroundedAnswerEvidenceDeclaration,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ContentRedactionPolicy, ContextProfile } from "@oscharko-dev/keiko-contracts";
import {
  deriveContextProfileFromCapability,
  DEFAULT_CONTEXT_PROFILE,
  maxUtf8BytesForTokenBudget,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/text-safety";
import { type RouteContext, type RouteResult, errorBody } from "./routes.js";
import {
  type Redactor,
  type UiHandlerDeps,
  currentContextProfileForModel,
  currentGatewayConfig,
  currentGroundingLimits,
  currentOwnAssessmentPolicy,
  currentRedactionSecrets,
} from "./deps.js";
import type { Chat, ChatConnectedScope, ChatMessage } from "./store/index.js";
import {
  type GroundedAnswerOptions,
  ClarificationNeededError,
  clarificationUserMessage,
  connectedContextSearchScope,
  runGroundedExploration,
  type GroundedAnswerer,
  type OrchestratorInput,
  type OrchestratorOutput,
} from "./grounded-orchestrator.js";
import { createEntailmentStage, type EntailmentStage } from "./grounded-entailment-stage.js";
import {
  createGroundedSynthesisCallBudget,
  createGroundedSynthesisAttemptAdmission,
  type GroundedSynthesisCallBudget,
  type GroundedAnswerResult,
} from "./grounded-answer.js";
import { microIndexForGroundedScope } from "./grounded-context-index.js";
import { deriveGroundedContextAssembly } from "./grounded-context-diagnostics.js";
import { configuredContextPackRerankerFor } from "./grounded-context-pack-reranker.js";
import { configuredGroundedSemanticRequest } from "./grounded-semantic-request.js";
import {
  createSemanticRefreshDocumentBudget,
  type SemanticRefreshDocumentBudget,
} from "./grounded-repo-semantic-search.js";
import {
  handleLocalKnowledgeGroundedAsk,
  knowledgeEmbeddingEpochChangedResult,
} from "./local-knowledge-grounded-qa.js";
import {
  assertKnowledgeEmbeddingEpoch,
  KnowledgeEmbeddingEpochChanged,
  type KnowledgeEmbeddingEpoch,
} from "./knowledge-embedding-epoch.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import {
  buildConnectedScopes,
  createMultiSourceAnswerer,
  defaultRetriever,
  groundedSourceScopeFingerprint,
  runMultiSourceAsk,
  type GroundedRetriever,
  type MultiSourceAnswerer,
} from "./grounded-qa-multi-source.js";
import {
  buildLocalKnowledgeScopes,
  runHybridGroundedAsk,
  type ConnectorRetrieve,
  type EntailmentStageFactory,
  type FolderRetriever,
  type HybridAnswerer,
} from "./grounded-qa-hybrid.js";
import { groundedSystemPrompt } from "./grounded-prompt.js";
import type { OwnAssessmentPolicy } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import { singleSentEvidencePack, withSentEvidenceInventory } from "./grounded-answer-evidence.js";
import {
  isExpectedWorkspaceRootFailure,
  recordWorkspaceRootDenial,
  recordWorkspaceRootDenied,
  recordWorkspaceRootUnavailable,
  resolveRecordedWorkspaceRoot,
  workspaceRootFailureStatus,
  type WorkspaceRootDenialLogContext,
} from "./workspace-root-denial-log.js";
import {
  uncitedMemoryContextMarker,
  connectedSearchNoEvidenceAnswer,
  type NumericEntailmentEvidence,
} from "./grounded-faithfulness.js";
import {
  commitGroundedTurn,
  discardGroundedTurn,
  rememberGroundedTurn,
  stageGroundedTurn,
  type GroundedTurnRecord,
} from "./grounded-turn-registry.js";
import { assertUsableAssistantContent } from "./assistant-response.js";
import {
  canonicalChatTurnGroundingScopeIdentity,
  canonicalChatTurnIdentityContent,
  canonicalChatTurnMemorySemantics,
} from "./chat-turn-identity.js";
import { CHAT_TURN_WAIT_CANCELLED, runSerializedChatTurn } from "./chat-turn-serializer.js";
import { createChatApprovalRequest } from "./chat-approval-continuation.js";
import {
  beginAppSessionOperation,
  resolveAppSessionReadAuthority,
} from "./coding-app-session/appSessionReadAuthority.js";
import {
  createOrdinaryWorkspaceRootAccess,
  requiresConfiguredManagedWorkspaceAuthority,
  resolveManagedWorkspaceRootAccess,
  type WorkspaceRootAccess,
} from "./task-workspace/workspace-root-access.js";
import {
  readBoundedRequestBody,
  RequestBodyCancelledError,
  RequestBodyTooLargeError,
} from "./bounded-request-body.js";
import {
  resolveConversationMemoryContext,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import {
  CONVERSATION_REMEMBER_REFUSED_NOTICE,
  escapeConversationMemoryFenceMarkers,
  renderConversationMemoryContextBlock,
  renderStandingProfileBlock,
} from "./conversation-prompt.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { logExplicitMemoryRemember } from "./memory-explicit-statement-log.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { evidenceRetentionObserver } from "./evidence-retention-log.js";
import { emitGatewayErrorDiagnostic } from "./gateway-error-diagnostic.js";
import { gatewayErrorStatus } from "./grounded-gateway-error-status.js";
import {
  buildAnswerCitations as projectAnswerCitations,
  buildPackCitations,
  documentFormatForAtom,
} from "./grounded-citation-projection.js";
import { persistGroundedExchange } from "./grounded-message-persistence.js";
import { awaitInitializedConversationReadiness } from "./gateway-readiness.js";
import {
  invalidConversationModelResult,
  captureConversationReadinessAdmission,
  mappedConversationReadinessError,
  validateConversationReadinessAdmission,
  withConversationReadinessAdmission,
  type ConversationReadinessAdmission,
} from "./conversation-readiness-admission.js";

export { persistGroundedExchange } from "./grounded-message-persistence.js";

// ─── Body parsing (mirrors store-handlers' bounded reader) ────────────────────

// Keep the grounded and plain canonical-chat admission envelope identical. JSON escaping can
// expand a valid 256 kB transcript by up to six bytes per code unit; the content itself remains
// authoritatively bounded by UTF-8 bytes in parseBody.
const MAX_BODY_BYTES = 2_000_000;

export function badRequest(message: string): RouteResult {
  return { status: 400, body: errorBody("BAD_REQUEST", message) };
}

export function clarificationRequest(message: string): RouteResult {
  return { status: 400, body: errorBody("CLARIFICATION_NEEDED", message) };
}

function notFound(message: string): RouteResult {
  return { status: 404, body: errorBody("NOT_FOUND", message) };
}

function payloadTooLarge(): RouteResult {
  return {
    status: 413,
    body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
  };
}

export function internalError(message: string, correlationId?: string): RouteResult {
  return { status: 500, body: errorBody("INTERNAL", message, correlationId) };
}

function groundedCompletionFailure(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  completionKind: "conflict",
): RouteResult {
  const message = "Canonical grounded chat turn completion conflicted.";
  emitServerDiagnostic(deps.diagnostics, {
    ...serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "POST /api/chats/messages/grounded",
      source: "grounded.qa.turn-completion",
      error: new Error(message),
      summary: "grounded-turn-completion-conflicted",
      redact: (value): string => redactString(deps.redactor, value),
    }),
    code: "GROUNDED_TURN_COMPLETION_CONFLICTED",
    httpStatus: 500,
    diagnosticStage: "grounded-turn-completion",
    diagnosticOutcome: "request-failed",
    completionKind,
  });
  return internalError(message, correlationId);
}

export function mappedContextPackValidationError(
  error: unknown,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult | undefined {
  const failure = caughtGroundedPackValidation(error);
  if (failure === undefined) return undefined;
  recordGroundedPackValidation(deps, correlationId, failure, "request-failed");
  return internalError(GROUNDED_PACK_VALIDATION_MESSAGE, correlationId);
}

// Issue #154 (GAP-B) — the dynamic `error.message` of a GatewayError may echo the provider base
// URL, an `Authorization: Bearer …` header, or an `api-key: …` value back from the provider's
// response. It is scrubbed through the SAME boundary as the desktop chat path
// (redact + currentRedactionSecrets) before crossing the browser wire. The static `error.code`
// enum and the fixed cancellation string carry no caller data and stay verbatim. Reading the LIVE
// secrets via currentRedactionSecrets(deps) (not the startup snapshot) scrubs apiKey/baseUrl values
// added through PATCH /api/gateway/config after process start (Epic #177).
export { gatewayErrorStatus };

// ADR-0173 D5 g25/g27 — mirrors the buffered desktop chat path (`chat-handlers.ts`): a GatewayError
// mapped straight to an HTTP response used to leave no trace in the operator diagnostic sink, unlike
// the SSE chat path, which already routed the same error class through it. A cancellation is the
// caller's own choice, not a failure, so it is excluded — matching the buffered path's convention
// of never diagnosing an intentional cancel.
function gatewayErrorResult(
  error: GatewayError,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult {
  if (error instanceof CancelledError) {
    return { status: 499, body: errorBody(error.code, "Grounded request was cancelled.") };
  }
  emitGatewayErrorDiagnostic(
    deps,
    error,
    correlationId,
    "POST /api/chats/messages/grounded",
    "grounded.qa",
  );
  const status = gatewayErrorStatus(error);
  const message = redact(error.message, currentRedactionSecrets(deps));
  return { status, body: errorBody(error.code, message) };
}

export function mappedGatewayError(
  error: unknown,
  deps: UiHandlerDeps,
  correlationId?: string,
): RouteResult | undefined {
  return (
    mappedConversationReadinessError(error) ??
    (error instanceof GatewayError ? gatewayErrorResult(error, deps, correlationId) : undefined) ??
    (error instanceof CatalogDispatchFault
      ? catalogDispatchErrorResult(error, deps, correlationId, true, [
          "POST /api/chats/messages/grounded",
          "grounded.qa",
        ])
      : undefined)
  );
}

function pathDeniedResult(error: PathDeniedError): RouteResult {
  return {
    status: 400,
    body: errorBody(error.code, "The workspace path is denied by policy."),
  };
}

function primaryWorkspaceFailure(error: unknown): unknown {
  if (!(error instanceof AggregateError)) return error;
  const primary: unknown = error.cause;
  if (primary instanceof WorkspaceError) return primary;
  if (primary instanceof Error && primary.cause instanceof WorkspaceError) return primary.cause;
  return error;
}

function unavailableWorkspaceResult(error: unknown, correlationId?: string): RouteResult {
  return workspaceRootFailureStatus(error) === 503
    ? {
        status: 503,
        body: errorBody(
          "UNAVAILABLE",
          "The connected source is temporarily unavailable. Please try again.",
          correlationId,
        ),
      }
    : badRequest("Connected scope root is not accessible.");
}

export function mappedWorkspaceError(
  error: unknown,
  context: WorkspaceRootDenialLogContext = {},
): RouteResult | undefined {
  const failure = primaryWorkspaceFailure(error);
  if (failure instanceof PathDeniedError) return pathDeniedResult(failure);
  if (failure instanceof WorkspaceNotFoundError) {
    recordWorkspaceRootUnavailable(failure, context);
    return unavailableWorkspaceResult(failure, context.correlationId);
  }
  if (
    failure instanceof RepoSearchInvalidQueryError ||
    failure instanceof RepoSearchInvalidRangeError ||
    failure instanceof RepoSearchUnsupportedFileError
  ) {
    return badRequest(failure.message);
  }
  return undefined;
}

export interface GroundedRetrievalContinuityInput {
  readonly assistantReferents?: readonly AssistantRetrievalReference[] | undefined;
  readonly previousRetrievalIntent?: RetrievalIntent | undefined;
  readonly continuityReferentSource?: ContinuityReferentSource | undefined;
}

function assistantReferencesForSource(
  references: readonly AssistantRetrievalReference[] | undefined,
  sourceScopeFingerprint: string | undefined,
): readonly AssistantRetrievalReference[] | undefined {
  if (sourceScopeFingerprint === undefined) return references;
  return references
    ?.filter(
      (reference) =>
        reference.sourceScopeFingerprint === undefined ||
        reference.sourceScopeFingerprint === sourceScopeFingerprint,
    )
    .map(({ path, line, origin }) => ({ path, ...(line === undefined ? {} : { line }), origin }));
}

export function groundedRetrievalContinuityFields(
  input: GroundedRetrievalContinuityInput,
  scope?: SelectedScope,
  connectedScope?: ChatConnectedScope,
  selectedFingerprints?: ReadonlyMap<ChatConnectedScope, string>,
): GroundedRetrievalContinuityInput {
  const sourceScopeFingerprint =
    scope === undefined
      ? undefined
      : groundedSourceScopeFingerprint(scope, connectedScope, selectedFingerprints);
  const assistantReferents = assistantReferencesForSource(
    input.assistantReferents,
    sourceScopeFingerprint,
  );
  const continuityReferentSource =
    assistantReferents?.length === 0 &&
    input.continuityReferentSource?.startsWith("assistant-") === true
      ? "none"
      : input.continuityReferentSource;
  return {
    ...(assistantReferents === undefined ? {} : { assistantReferents }),
    ...(input.previousRetrievalIntent === undefined
      ? {}
      : { previousRetrievalIntent: input.previousRetrievalIntent }),
    ...(continuityReferentSource === undefined ? {} : { continuityReferentSource }),
  };
}

export interface AskInput extends GroundedRetrievalContinuityInput, GitHubChatReviewRequest {
  readonly retrievalContent?: string | undefined;
  readonly chatId: string;
  readonly content: string;
  readonly draftSubmission?: ChatDraftSubmission | undefined;
  readonly clientTurnId?: string | undefined;
  readonly expectedGroundingScopeIdentity?: string | undefined;
  readonly expectedSkillSelectionRevision?: number | null | undefined;
  readonly answerContent?: string | undefined;
  readonly modelId: string | undefined;
  readonly memory?: ParsedConversationMemoryRequest | undefined;
}

type ParseResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "err"; readonly result: RouteResult };

function parseJsonObject(raw: string): ParseResult<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? {} : JSON.parse(raw);
  } catch {
    return { kind: "err", result: badRequest("Request body is not valid JSON.") };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "err", result: badRequest("Request body must be a JSON object.") };
  }
  return { kind: "ok", value: parsed as Record<string, unknown> };
}

function parseOptionalModelId(obj: Record<string, unknown>): ParseResult<string | undefined> {
  if (!("modelId" in obj)) return { kind: "ok", value: undefined };
  if (typeof obj.modelId !== "string" || obj.modelId.trim().length === 0) {
    return {
      kind: "err",
      result: badRequest('Field "modelId" must be a non-empty string when provided.'),
    };
  }
  return { kind: "ok", value: obj.modelId.trim() };
}

function parseGroundedExtras(
  obj: Record<string, unknown>,
): ParseResult<
  Pick<
    AskInput,
    | "clientTurnId"
    | "draftSubmission"
    | "expectedGroundingScopeIdentity"
    | "expectedSkillSelectionRevision"
    | "memory"
    | "uiLanguage"
    | "githubReviewPublication"
  >
> {
  const review = githubChatReviewRequest(obj);
  if (review === undefined)
    return { kind: "err", result: badRequest("Invalid GitHub review choice.") };
  const expectedSkillSelectionRevision = parseExpectedSkillSelectionRevision(
    obj.expectedSkillSelectionRevision,
  );
  if (isRouteResult(expectedSkillSelectionRevision))
    return { kind: "err", result: expectedSkillSelectionRevision };
  const memory = parseMemoryRequest(obj.memory);
  if (isRouteResult(memory)) return { kind: "err", result: memory };
  const admission = parseChatTurnAdmission(obj);
  if (isRouteResult(admission)) return { kind: "err", result: admission };
  const expectedGroundingScopeIdentity = parseExpectedGroundingScopeIdentity(
    obj.expectedGroundingScopeIdentity,
  );
  if (isRouteResult(expectedGroundingScopeIdentity)) {
    return { kind: "err", result: expectedGroundingScopeIdentity };
  }
  return {
    kind: "ok",
    value: {
      ...(memory === undefined ? {} : { memory }),
      ...review,
      ...(expectedSkillSelectionRevision === undefined ? {} : { expectedSkillSelectionRevision }),
      ...admission,
      ...(expectedGroundingScopeIdentity === undefined ? {} : { expectedGroundingScopeIdentity }),
    },
  };
}

function parseBody(raw: string): ParseResult<AskInput> {
  const objResult = parseJsonObject(raw);
  if (objResult.kind === "err") return objResult;
  const obj = objResult.value;
  const chatId = typeof obj.chatId === "string" ? obj.chatId : "";
  const content = typeof obj.content === "string" ? obj.content.trim() : "";
  const modelIdResult = parseOptionalModelId(obj);
  if (modelIdResult.kind === "err") return modelIdResult;
  if (chatId.length === 0) {
    return { kind: "err", result: badRequest('Field "chatId" is required.') };
  }
  if (
    content.length === 0 ||
    content.length > MAX_DESKTOP_CHAT_INPUT_CHARS ||
    Buffer.byteLength(content, "utf8") > MAX_DESKTOP_CHAT_INPUT_BYTES
  ) {
    return {
      kind: "err",
      result: badRequest(
        `Field "content" must be between 1 and ${String(MAX_DESKTOP_CHAT_INPUT_BYTES)} UTF-8 bytes.`,
      ),
    };
  }
  const extras = parseGroundedExtras(obj);
  if (extras.kind === "err") return extras;
  return {
    kind: "ok",
    value: {
      chatId,
      content,
      modelId: modelIdResult.value,
      ...extras.value,
    },
  };
}

// ─── Scope / query construction ───────────────────────────────────────────────

// SHA-256(chatId + connectedAtMs) truncated to 16 hex chars — deterministic across calls so
// the assembler's pack stableId is stable for a given chat-scope binding. The scopeId is
// observable only inside the BFF; no client trust is placed on the value.
function deriveScopeId(chat: Chat): string {
  if (chat.connectedScope === undefined) {
    return `chat-${chat.id}`;
  }
  const hash = createHash("sha256")
    .update(
      `${chat.id}|${String(chat.connectedScope.connectedAtMs)}|${chat.connectedScope.root ?? ""}`,
    )
    .digest("hex");
  return `cs-${hash.slice(0, 16)}`;
}

// Epic #532 — per-source scope id for the multi-source path. The index makes ids distinct even
// when two connected scopes share a root and connectedAtMs (e.g. the same folder added twice with
// differing relativePaths). The single-source path keeps `deriveScopeId(chat)` (index-free) so its
// scopeId — which the microIndex key and audit evidence derive from — stays byte-identical (AC5).
export function deriveScopeIdFrom(chat: Chat, cs: ChatConnectedScope, index: number): string {
  const hash = createHash("sha256")
    .update(`${chat.id}|${String(cs.connectedAtMs)}|${cs.root ?? ""}|${String(index)}`)
    .digest("hex");
  return `cs-${hash.slice(0, 16)}`;
}

// Builds ONE SelectedScope from a connected scope. `scopeId` is supplied by the caller so the
// single path can pass the legacy `deriveScopeId(chat)` value while the multi path passes a
// per-source id; everything else is identical between the two paths.
export function buildSelectedScopeFrom(
  chat: Chat,
  cs: ChatConnectedScope,
  scopeId: string,
): SelectedScope {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    scopeId,
    // Epic #532 — a connected folder may live outside the chat's project. When the scope carries
    // its own validated root, ground against that folder; otherwise fall back to the chat project.
    workspaceRoot: cs.root ?? chat.projectPath,
    kind: cs.kind,
    relativePaths: cs.relativePaths,
    conversationId: chat.id,
    connectedAtMs: cs.connectedAtMs,
    // This scope was built from a user-connected folder/files (Files↔Chat edge or scope pill), so
    // the planner may accept plain natural-language questions without a file/symbol anchor.
    explicitConnection: true,
  };
}

function buildSelectedScope(chat: Chat): SelectedScope | undefined {
  const cs = chat.connectedScope;
  if (cs === undefined) return undefined;
  return buildSelectedScopeFrom(chat, cs, deriveScopeId(chat));
}

const GROUNDED_SCOPE_ACCESS: unique symbol = Symbol("grounded-scope-access");

interface GroundedScopeAccessCarrier {
  readonly [GROUNDED_SCOPE_ACCESS]: WorkspaceRootAccess;
}

function scopeWithWorkspaceAccess(
  scope: ChatConnectedScope,
  access: WorkspaceRootAccess,
): ChatConnectedScope {
  const canonical: ChatConnectedScope & Partial<GroundedScopeAccessCarrier> = {
    ...scope,
    root: access.canonicalRoot,
  };
  Object.defineProperty(canonical, GROUNDED_SCOPE_ACCESS, { value: access });
  return canonical;
}

/** Returns only authority minted during this grounded operation; persisted scopes cannot forge it. */
export function groundedScopeWorkspaceFs(scope: ChatConnectedScope): WorkspaceFs | undefined {
  const access = (scope as Partial<GroundedScopeAccessCarrier>)[GROUNDED_SCOPE_ACCESS];
  return access !== undefined && access.canonicalRoot === scope.root ? access.fs : undefined;
}

function managedGroundedRootAccess(
  rootInput: string,
  deps: UiHandlerDeps,
  request: IncomingMessage | undefined,
  correlationId: string | undefined,
): WorkspaceRootAccess | undefined {
  if (request === undefined || resolveAppSessionReadAuthority(deps, request) === undefined) {
    return undefined;
  }
  return resolveManagedWorkspaceRootAccess(deps, rootInput, { correlationId });
}

function deniedManagedGroundedRoot(correlationId: string | undefined): RouteResult {
  const error = new PathDeniedError(
    "managed workspace authority is required",
    "[managed-task-workspace]",
  );
  recordWorkspaceRootDenial(error, { correlationId });
  return pathDeniedResult(error);
}

/** @returns the canonical workspace root, or the route result that refuses the request. */
function canonicalGroundedRoot(
  rootInput: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): string | RouteResult {
  let realRoot: string;
  try {
    realRoot = resolveRecordedWorkspaceRoot(nodeWorkspaceFs, rootInput, { correlationId });
  } catch (error) {
    if (error instanceof PathDeniedError) {
      return pathDeniedResult(error);
    }
    if (!isExpectedWorkspaceRootFailure(error)) throw error;
    recordWorkspaceRootUnavailable(error, { correlationId });
    return unavailableWorkspaceResult(error, correlationId);
  }
  const redacted = deps.redactor(realRoot);
  if (typeof redacted === "string" && redacted !== realRoot) {
    recordWorkspaceRootDenied(
      {
        reason: "credential-shaped-root",
        failureKind: "CREDENTIAL_SHAPED_METADATA",
        errorKind: "permission-denied",
      },
      { correlationId },
    );
    return badRequest("Connected scope root contains credential-shaped metadata.");
  }
  return realRoot;
}

function groundedRootAccess(
  rootInput: string,
  deps: UiHandlerDeps,
  request: IncomingMessage | undefined,
  correlationId: string | undefined,
): WorkspaceRootAccess | RouteResult {
  const managed = managedGroundedRootAccess(rootInput, deps, request, correlationId);
  if (managed !== undefined) return managed;
  if (requiresConfiguredManagedWorkspaceAuthority(deps, rootInput)) {
    return deniedManagedGroundedRoot(correlationId);
  }
  const canonical = canonicalGroundedRoot(rootInput, deps, correlationId);
  return typeof canonical === "string" ? createOrdinaryWorkspaceRootAccess(canonical) : canonical;
}

// A scope that failed canonicalization. `reason` is the original RouteResult (preserved verbatim
// for hard-fail cases when every source is denied). `message` is a safe, non-path skip notice.
interface SkippedFolderScope {
  readonly label: string;
  readonly message: string;
  readonly reason: RouteResult;
}

interface CanonicalizedFolderScopes {
  readonly canonical: readonly ChatConnectedScope[];
  readonly skipped: readonly SkippedFolderScope[];
  readonly sourceScopeFingerprints: ReadonlyMap<ChatConnectedScope, string>;
}

function skippedFolderMessage(result: RouteResult): string {
  const body = result.body as { error?: { message?: string } };
  return body.error?.message ?? "not accessible";
}

// Fail-soft canonicalization: inaccessible/denied scopes are collected in `skipped` instead of
// aborting the entire request. If no healthy scope remains, retain the recorded failure status;
// transient server/filesystem outages take precedence over invalid or unavailable selections.
function canonicalizeGroundedFolderScopes(
  chat: Chat,
  deps: UiHandlerDeps,
  scopes: readonly ChatConnectedScope[],
  request: IncomingMessage | undefined,
  correlationId: string | undefined,
): CanonicalizedFolderScopes {
  const canonical: ChatConnectedScope[] = [];
  const skipped: SkippedFolderScope[] = [];
  const sourceScopeFingerprints = new Map<ChatConnectedScope, string>();
  for (const scope of scopes) {
    const rootInput = scope.root ?? chat.projectPath;
    const access = groundedRootAccess(rootInput, deps, request, correlationId);
    if ("status" in access) {
      const label = scope.root !== undefined ? basename(scope.root) : "project";
      skipped.push({ label, message: skippedFolderMessage(access), reason: access });
      continue;
    }
    const admittedScope = scopeWithWorkspaceAccess(scope, access);
    canonical.push(admittedScope);
    // Attribution retains the human-selected identity; canonical roots govern filesystem access.
    sourceScopeFingerprints.set(
      admittedScope,
      groundedSourceScopeFingerprint(buildSelectedScopeFrom(chat, scope, "source-attribution")),
    );
  }
  return { canonical, skipped, sourceScopeFingerprints };
}

// The canonical list is authoritative even when it is EMPTY. With every folder denied or
// inaccessible, returning the original chat would let its legacy single `connectedScope` resurface
// through `buildConnectedScopes` on the hybrid path (2+ connectors) and be retrieved without the
// authority canonicalization withheld (#3376 review P1).
function withCanonicalFolderScopes(chat: Chat, scopes: readonly ChatConnectedScope[]): Chat {
  return { ...chat, connectedScopes: scopes, connectedScope: scopes[0] };
}

export function buildQuery(content: string, nowMs: () => number): RetrievalQuery {
  return {
    kind: "natural-language",
    text: content,
    caseSensitive: false,
    maxResults: DEFAULT_LEXICAL_MATCH_LIMIT,
    emittedAtMs: nowMs(),
  };
}

// ─── Model Gateway answerer ───────────────────────────────────────────────────

function chatCapability(deps: UiHandlerDeps, modelId: string): ModelCapability | undefined {
  const config = currentGatewayConfig(deps);
  return config === undefined ? findCapability(modelId) : findConfiguredCapability(config, modelId);
}

/** @returns the chat model id to use, or the 400 route result for an id that is not one. */
function resolveGroundedModelId(
  deps: UiHandlerDeps,
  chat: Chat,
  requestedModelId: string | undefined,
): string | RouteResult {
  const modelId = requestedModelId ?? chat.selectedModel;
  const capability = chatCapability(deps, modelId);
  if (capability?.kind !== "chat") {
    return invalidConversationModelResult(capability !== undefined);
  }
  return modelId;
}

export function ensureNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new CancelledError("grounded request cancelled");
  }
}

function formatLineRange(citation: GroundedEvidenceCitation): string {
  if (citation.lineRange === undefined) return citation.scopePath;
  return `${citation.scopePath}:${String(citation.lineRange.startLine)}-${String(citation.lineRange.endLine)}`;
}

function redactedString(redactor: Redactor, value: string): string {
  // GRD-001: strip Trojan-source / invisible format chars BEFORE redaction so a zero-width
  // character cannot split a secret shape past the redactor, and so reordered/hidden text
  // never reaches the prompt or the browser-rendered wire.
  const safe = stripUnsafeFormatChars(value);
  const redacted = redactor(safe);
  return typeof redacted === "string" ? redacted : safe;
}

export function promptSafeExcerptText(value: string): string {
  return value.replaceAll("```", "` ` `");
}

export function promptByteLength(messages: readonly GatewayChatMessage[]): number {
  return Buffer.byteLength(messages.map((message) => message.content).join("\n"), "utf8");
}

export function modelInputPromptByteLimit(modelInputTokensMax: number): number {
  return maxUtf8BytesForTokenBudget(modelInputTokensMax);
}

function contextProfileForGroundedModel(
  deps: UiHandlerDeps,
  modelId: string,
): ContextProfile | undefined {
  const resolvedProfile = currentContextProfileForModel(deps, modelId);
  if (resolvedProfile !== undefined) {
    return resolvedProfile;
  }
  const config = currentGatewayConfig(deps);
  if (config === undefined) {
    return undefined;
  }
  const capability = findConfiguredCapability(config, modelId);
  return capability?.kind === "chat" ? deriveContextProfileFromCapability(capability) : undefined;
}

export function modelWindowAwareBudget(deps: UiHandlerDeps, modelId: string): ExplorationBudget {
  const profile = contextProfileForGroundedModel(deps, modelId);
  const followUpPassesMax = connectedFollowUpConfiguration(
    deps.env.KEIKO_CONNECTED_FOLLOW_UP_PASSES_MAX,
  ).passesMax;
  if (profile === undefined) return { ...DEFAULT_EXPLORATION_BUDGET, followUpPassesMax };
  return {
    ...DEFAULT_EXPLORATION_BUDGET,
    followUpPassesMax,
    modelInputTokensMax: profile.effectiveInputBudget,
    modelOutputTokensMax: profile.reservedOutputTokens,
  };
}

function clampUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return value.slice(0, (value.codePointAt(low - 1) ?? 0) > 0xffff ? low - 1 : low);
}

function positiveInteger(value: number): number | undefined {
  const n = Math.floor(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function groundedPromptInputTokensForCapability(
  capability: ModelCapability | undefined,
): number | undefined {
  if (capability?.kind !== "chat") return undefined;
  // Reuse the shared capability→profile fallback (context-engineering.ts) so a
  // placeholder capability (contextWindow=0 / maxOutputTokens=0) yields the same
  // DEFAULT_CONTEXT_PROFILE-scaled budget the exploration phase already uses,
  // instead of returning undefined and silently inheriting a second, independently
  // derived default.
  return deriveContextProfileFromCapability(capability).effectiveInputBudget;
}

export interface GroundedGatewayPromptOptions {
  readonly protectedSkill?: MarkdownSkillDocument | undefined;
  readonly ownAssessmentPolicy?: OwnAssessmentPolicy | undefined;
  /** #4098: the Chat content policy the system prompt states; absent keeps the default prompt. */
  readonly contentRedaction?: ContentRedactionPolicy | undefined;
  readonly gitHubUnavailableNotice?: string | undefined;
  readonly modelInputTokensMax?: number | undefined;
  readonly callerInputTokensMax?: number | undefined;
  readonly tokenAccounting?: ContextProfile["tokenAccounting"];
  readonly historyPlan?: GroundedHistoryPlan | undefined;
  readonly requiredEvidencePaths?: readonly string[] | undefined;
  readonly requiredEvidenceAtomIds?: readonly string[] | undefined;
}

function withPromptModelInputBudget(
  pack: ConnectedContextPack,
  modelInputTokensMax: number | undefined,
): ConnectedContextPack {
  const effective =
    modelInputTokensMax === undefined ? undefined : positiveInteger(modelInputTokensMax);
  if (effective === undefined || effective === pack.budget.modelInputTokensMax) return pack;
  return { ...pack, budget: { ...pack.budget, modelInputTokensMax: effective } };
}

function withCallerPromptInputBudget(
  pack: ConnectedContextPack,
  callerInputTokensMax: number | undefined,
): ConnectedContextPack {
  if (callerInputTokensMax === undefined) return pack;
  const modelInputTokensMax = Math.min(
    pack.budget.modelInputTokensMax,
    Math.max(0, Math.floor(callerInputTokensMax)),
  );
  return { ...pack, budget: { ...pack.budget, modelInputTokensMax } };
}

export function assertGroundedPromptOverheadFits(
  overhead: { readonly bytes: number; readonly tokens: number },
  modelInputTokensMax: number,
  callerInputTokensMax: number | undefined,
): void {
  const limit = modelInputPromptByteLimit(modelInputTokensMax);
  if (overhead.bytes > limit || overhead.tokens > modelInputTokensMax)
    throw new ContextOverflowError(
      `Grounded prompt overhead (${String(overhead.bytes)} bytes) exceeds model input limit (${String(limit)} bytes).`,
    );
  if (
    callerInputTokensMax !== undefined &&
    (overhead.bytes > modelInputPromptByteLimit(callerInputTokensMax) ||
      overhead.tokens > callerInputTokensMax)
  )
    throw new CallerAttemptAdmissionError(
      `Grounded prompt overhead (${String(overhead.bytes)} bytes) exceeds remaining caller input allowance (${String(modelInputPromptByteLimit(callerInputTokensMax))} bytes).`,
    );
}

function packExcerptCount(pack: ConnectedContextPack): number {
  return pack.files.reduce((count, file) => count + file.excerpts.length, 0);
}

const PROMPT_PROVENANCE_PRIORITY: Record<EvidenceAtom["provenance"]["kind"], number> = {
  "model-rerank": 7,
  "semantic-search": 7,
  structural: 6,
  "excerpt-read": 5,
  "lexical-search": 4,
  "document-extract": 4,
  "git-history": 3,
  "file-listing": 2,
};

function promptExcerptScore(excerpt: ContextExcerpt): number {
  return Number.isFinite(excerpt.atom.score) ? excerpt.atom.score : 0;
}

function promptExcerptProvenancePriority(excerpt: ContextExcerpt): number {
  return PROMPT_PROVENANCE_PRIORITY[excerpt.atom.provenance.kind];
}

export function withPromptExcerptByteLimit(
  pack: ConnectedContextPack,
  maxExcerptBytes: number,
): ConnectedContextPack {
  const excerptCount = packExcerptCount(pack);
  return withPromptExcerptTotalByteBudget(pack, Math.max(0, maxExcerptBytes) * excerptCount);
}

interface RankedPromptExcerpt {
  readonly fileIndex: number;
  readonly excerptIndex: number;
  readonly excerpt: ContextExcerpt;
}

function rankedPromptExcerpts(
  pack: ConnectedContextPack,
  requiredEvidencePaths: readonly string[] = [],
  requiredEvidenceAtomIds: readonly string[] = [],
): readonly RankedPromptExcerpt[] {
  const ranked: RankedPromptExcerpt[] = [];
  for (let fileIndex = 0; fileIndex < pack.files.length; fileIndex += 1) {
    const file = pack.files[fileIndex];
    if (file === undefined) continue;
    for (let excerptIndex = 0; excerptIndex < file.excerpts.length; excerptIndex += 1) {
      const excerpt = file.excerpts[excerptIndex];
      if (excerpt === undefined) continue;
      ranked.push({ fileIndex, excerptIndex, excerpt });
    }
  }
  ranked.sort(
    (a, b) =>
      Number(requiredEvidencePaths.includes(b.excerpt.atom.scopePath)) -
        Number(requiredEvidencePaths.includes(a.excerpt.atom.scopePath)) ||
      Number(requiredEvidenceAtomIds.includes(b.excerpt.atom.stableId)) -
        Number(requiredEvidenceAtomIds.includes(a.excerpt.atom.stableId)) ||
      promptExcerptScore(b.excerpt) - promptExcerptScore(a.excerpt) ||
      promptExcerptProvenancePriority(b.excerpt) - promptExcerptProvenancePriority(a.excerpt) ||
      a.fileIndex - b.fileIndex ||
      a.excerptIndex - b.excerptIndex,
  );
  return ranked;
}

function excerptWithContent(
  excerpt: ContextExcerpt,
  content: string,
  scopeId: string,
  lineOffset = 0,
): ContextExcerpt {
  const original = excerpt.atom.lineRange;
  if (original === undefined || content === excerpt.content)
    return { ...excerpt, content, contentBytes: Buffer.byteLength(content, "utf8") };
  const lineCount = content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
  const lineRange = {
    startLine: original.startLine + lineOffset,
    endLine: Math.min(
      original.endLine,
      original.startLine + lineOffset + Math.max(1, lineCount) - 1,
    ),
  };
  const atom = {
    ...excerpt.atom,
    lineRange,
    stableId: evidenceAtomStableId({
      scopeId,
      scopePath: excerpt.atom.scopePath,
      lineRange,
      provenanceKind: excerpt.atom.provenance.kind,
      provenanceTool: excerpt.atom.provenance.tool,
      queryFingerprint: excerpt.atom.provenance.queryFingerprint,
    }),
  };
  return { ...excerpt, atom, content, contentBytes: Buffer.byteLength(content, "utf8") };
}

function fittingAnchorMatchesLine(
  line: string,
  anchor: SearchAnchor,
  caseSensitive: boolean,
): boolean {
  const term = caseSensitive ? (anchor.sourceTerm ?? anchor.term) : anchor.term;
  if (anchor.kind === "literal" && isNumberedCompoundQueryTerm(term))
    return containsNumberedCompoundQueryTerm(line, term, caseSensitive);
  return (caseSensitive ? line : line.toLowerCase()).includes(
    caseSensitive ? term : term.toLowerCase(),
  );
}

function fittingMatchedLine(
  lines: readonly string[],
  anchors: readonly SearchAnchor[],
  maxBytes: number,
  caseSensitive: boolean,
): number | undefined {
  let best: number | undefined;
  let bestScore = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (Buffer.byteLength(line, "utf8") > maxBytes) continue;
    const score = anchors.reduce(
      (sum, anchor) =>
        sum + (fittingAnchorMatchesLine(line, anchor, caseSensitive) ? anchor.weight : 0),
      0,
    );
    if (score <= bestScore) continue;
    bestScore = score;
    best = index;
  }
  return best;
}

function fittingExcerptContent(
  excerpt: ContextExcerpt,
  maxBytes: number,
  anchors: readonly SearchAnchor[],
  caseSensitive: boolean,
): { readonly content: string; readonly lineOffset: number } {
  const lines = excerpt.content.split("\n");
  const matched =
    excerpt.atom.lineRange === undefined
      ? undefined
      : fittingMatchedLine(lines, anchors, maxBytes, caseSensitive);
  if (matched === undefined)
    return { content: clampUtf8Bytes(excerpt.content, maxBytes), lineOffset: 0 };
  const sizes = lines.map((line) => Buffer.byteLength(line, "utf8"));
  let start = matched;
  let end = matched;
  let remaining = maxBytes - (sizes[matched] ?? 0);
  while (remaining > 0) {
    const before = start > 0 ? adjacentLineBytes(sizes, start - 1) : Infinity;
    const after = end + 1 < lines.length ? adjacentLineBytes(sizes, end + 1) : Infinity;
    if (before <= remaining) {
      start -= 1;
      remaining -= before;
    } else if (after <= remaining) {
      end += 1;
      remaining -= after;
    } else break;
  }
  return { content: lines.slice(start, end + 1).join("\n"), lineOffset: start };
}

function adjacentLineBytes(sizes: readonly number[], index: number): number {
  return (sizes[index] ?? 0) + 1;
}

function fittingQueryAnchors(query: RetrievalQuery): readonly SearchAnchor[] {
  return extractAnchors({
    text: query.text,
    maxAnchors: 8,
    caseSensitive: query.caseSensitive,
  }).anchors.filter((anchor) => anchor.kind !== "path");
}

function trimPromptExcerptTotalByteBudget(
  pack: ConnectedContextPack,
  maxExcerptBytes: number,
  requiredEvidencePaths: readonly string[] = [],
  requiredEvidenceAtomIds?: readonly string[],
): ConnectedContextPack {
  if (maxExcerptBytes <= 0) return { ...pack, files: [] };
  const byFile = new Map<number, ContextExcerpt[]>();
  const anchors = fittingQueryAnchors(pack.query);
  let remaining = Math.floor(maxExcerptBytes);
  for (const ranked of rankedPromptExcerpts(pack, requiredEvidencePaths, requiredEvidenceAtomIds)) {
    if (remaining <= 0) break;
    const fullBytes = Buffer.byteLength(ranked.excerpt.content, "utf8");
    if (fullBytes === 0) continue;
    const fitted =
      fullBytes <= remaining
        ? { content: ranked.excerpt.content, lineOffset: 0 }
        : fittingExcerptContent(ranked.excerpt, remaining, anchors, pack.query.caseSensitive);
    const { content, lineOffset } = fitted;
    if (content.length === 0) break;
    const bucket = byFile.get(ranked.fileIndex) ?? [];
    bucket.push(excerptWithContent(ranked.excerpt, content, pack.scope.scopeId, lineOffset));
    byFile.set(ranked.fileIndex, bucket);
    remaining -= Buffer.byteLength(content, "utf8");
    if (fullBytes > Buffer.byteLength(content, "utf8")) break;
  }
  const files = [...byFile.entries()]
    .sort((a, b) => {
      const bestA = a[1][0];
      const bestB = b[1][0];
      const scoreA = bestA === undefined ? 0 : promptExcerptScore(bestA);
      const scoreB = bestB === undefined ? 0 : promptExcerptScore(bestB);
      const provenanceA = bestA === undefined ? 0 : promptExcerptProvenancePriority(bestA);
      const provenanceB = bestB === undefined ? 0 : promptExcerptProvenancePriority(bestB);
      return scoreB - scoreA || provenanceB - provenanceA || a[0] - b[0];
    })
    .map(([fileIndex, excerpts]) => {
      const file = pack.files[fileIndex];
      if (file === undefined) throw new ContextOverflowError("Prompt excerpt file missing.");
      return { ...file, excerpts };
    });
  return {
    ...pack,
    files,
  };
}

export function withPromptExcerptBudget(
  pack: ConnectedContextPack,
  totalExcerptBytes: number,
  requiredEvidencePaths?: readonly string[],
  requiredEvidenceAtomIds?: readonly string[],
): ConnectedContextPack {
  return withPromptExcerptTotalByteBudget(
    pack,
    totalExcerptBytes,
    requiredEvidencePaths,
    requiredEvidenceAtomIds,
  );
}

function withPromptExcerptTotalByteBudget(
  pack: ConnectedContextPack,
  totalExcerptBytes: number,
  requiredEvidencePaths?: readonly string[],
  requiredEvidenceAtomIds?: readonly string[],
): ConnectedContextPack {
  const trimmed = trimPromptExcerptTotalByteBudget(
    pack,
    totalExcerptBytes,
    requiredEvidencePaths,
    requiredEvidenceAtomIds,
  );
  return refreshedPromptSelectionConfidence(trimmed);
}

function refreshedPromptSelectionConfidence(pack: ConnectedContextPack): ConnectedContextPack {
  return withContextualHintConfidence(
    pack,
    extractAnchors({
      text: pack.query.text,
      maxAnchors: 8,
      caseSensitive: pack.query.caseSensitive,
    }).anchors,
    Date.now(),
  );
}

type GroundedPromptBuilder = (
  question: string,
  pack: ConnectedContextPack,
  redactor: Redactor,
  omissionPathBytes?: number,
) => readonly GatewayChatMessage[];

interface FittedPromptPack {
  readonly omissionPathBytes: number;
  readonly messages: readonly GatewayChatMessage[];
  readonly pack: ConnectedContextPack;
}

export function fitPromptOmissionMetadata(
  build: (pathBytes: number) => readonly GatewayChatMessage[],
  fits: (messages: readonly GatewayChatMessage[]) => boolean,
  pathByteLimit: number,
):
  | { readonly messages: readonly GatewayChatMessage[]; readonly omissionPathBytes: number }
  | undefined {
  const minimum = build(0);
  if (!fits(minimum)) return undefined;
  let best = { messages: minimum, omissionPathBytes: 0 };
  let low = 1;
  let high = pathByteLimit;
  while (low <= high) {
    const bytes = Math.floor((low + high) / 2);
    const messages = build(bytes);
    if (fits(messages)) {
      best = { messages, omissionPathBytes: bytes };
      low = bytes + 1;
    } else high = bytes - 1;
  }
  return best;
}

function fitGroundedPrompt(
  question: string,
  pack: ConnectedContextPack,
  redactor: Redactor,
  build: GroundedPromptBuilder,
  options: GroundedGatewayPromptOptions = {},
): FittedPromptPack {
  const modelPack = withPromptModelInputBudget(pack, options.modelInputTokensMax);
  const budgetedPack = withCallerPromptInputBudget(modelPack, options.callerInputTokensMax);
  const fitRedactor = promptFitRedactor(redactor, budgetedPack.budget.excerptBytesMax);
  const fitOptions = { ...options, modelInputTokensMax: modelPack.budget.modelInputTokensMax };
  const limit = modelInputPromptByteLimit(budgetedPack.budget.modelInputTokensMax);
  const fits = (candidate: readonly GatewayChatMessage[]): boolean =>
    promptByteLength(candidate) <= limit &&
    countGatewayPromptTokens({ messages: candidate }, options.tokenAccounting) <=
      budgetedPack.budget.modelInputTokensMax;
  const messages = build(question, budgetedPack, fitRedactor);
  if (fits(messages)) return { messages, pack: budgetedPack, omissionPathBytes: limit };
  const metadataFit = fitPromptOmissionMetadata(
    (bytes) => build(question, budgetedPack, fitRedactor, bytes),
    fits,
    limit,
  );
  if (metadataFit !== undefined) return { ...metadataFit, pack: budgetedPack };

  const render = (candidate: ConnectedContextPack): readonly GatewayChatMessage[] =>
    build(question, candidate, fitRedactor, 0);
  // Adding uncertainty when a hint is clipped can make prompt cost nonmonotonic. Find the
  // source window with stable metadata first, then admit only its truthful, re-rendered form.
  const optimistic = fitExcerptPromptWindow(
    budgetedPack,
    render,
    fits,
    limit,
    fitOptions,
    trimPromptExcerptTotalByteBudget,
  );
  const observedPack = refreshedPromptSelectionConfidence(optimistic.pack);
  const observedMessages = render(observedPack);
  if (fits(observedMessages))
    return { messages: observedMessages, pack: observedPack, omissionPathBytes: 0 };
  return fitExcerptPromptWindow(
    budgetedPack,
    render,
    fits,
    limit,
    fitOptions,
    withPromptExcerptBudget,
  );
}

function fitExcerptPromptWindow(
  pack: ConnectedContextPack,
  build: (candidate: ConnectedContextPack) => readonly GatewayChatMessage[],
  fits: (messages: readonly GatewayChatMessage[]) => boolean,
  limit: number,
  options: GroundedGatewayPromptOptions,
  trim: typeof withPromptExcerptBudget,
): FittedPromptPack {
  const emptyPack = trim(pack, 0);
  const emptyMessages = build(emptyPack);
  const overheadBytes = promptByteLength(emptyMessages);
  assertGroundedPromptOverheadFits(
    {
      bytes: overheadBytes,
      tokens: countGatewayPromptTokens({ messages: emptyMessages }, options.tokenAccounting),
    },
    options.modelInputTokensMax ?? pack.budget.modelInputTokensMax,
    options.callerInputTokensMax,
  );
  let low = 0;
  let high = Math.max(0, limit - overheadBytes);
  let best: FittedPromptPack = { messages: emptyMessages, pack: emptyPack, omissionPathBytes: 0 };
  while (low <= high) {
    const totalExcerptBytes = Math.floor((low + high) / 2);
    const candidatePack = trim(
      pack,
      totalExcerptBytes,
      options.requiredEvidencePaths,
      options.requiredEvidenceAtomIds,
    );
    const candidate = build(candidatePack);
    if (fits(candidate)) {
      best = { messages: candidate, pack: candidatePack, omissionPathBytes: 0 };
      low = totalExcerptBytes + 1;
    } else {
      high = totalExcerptBytes - 1;
    }
  }
  return best;
}

function promptBudgetedMessages(
  question: string,
  pack: ConnectedContextPack,
  redactor: Redactor,
  build: GroundedPromptBuilder,
  options: GroundedGatewayPromptOptions = {},
): readonly GatewayChatMessage[] {
  return fitGroundedPrompt(question, pack, redactor, build, options).messages;
}

/** Excerpts that carry content: what a rendered folder prompt actually shows the model. */
export function promptExcerptCount(packs: readonly ConnectedContextPack[]): number {
  return packs.reduce(
    (total, pack) =>
      total +
      pack.files.reduce(
        (count, file) =>
          count + file.excerpts.filter((excerpt) => excerpt.content.length > 0).length,
        0,
      ),
    0,
  );
}

function expandFolderHistory(
  question: string,
  fitted: FittedPromptPack,
  redactor: Redactor,
  options: GroundedGatewayPromptOptions | undefined,
): { readonly question: string; readonly messages: readonly GatewayChatMessage[] } {
  const budget = withCallerPromptInputBudget(fitted.pack, options?.callerInputTokensMax).budget
    .modelInputTokensMax;
  return fitGroundedHistory(
    options?.historyPlan,
    {
      effectiveInputBudget: budget,
      tokenAccounting: options?.tokenAccounting,
      byteOverage: (messages) => promptByteLength(messages) - modelInputPromptByteLimit(budget),
    },
    { question, messages: fitted.messages },
    (value) => ({
      question: value,
      messages: buildRawGroundedGatewayMessages(
        value,
        fitted.pack,
        redactor,
        fitted.omissionPathBytes,
        options,
      ),
    }),
  );
}

/**
 * The folder prompt exactly as it is sent — fitted to the model's input budget — with the same
 * prompt rendered without excerpts, so the context meter can count the share the sources took
 * (grounded-prompt-context.ts).
 */
export function fittedGroundedGatewayPrompt(
  question: string,
  pack: ConnectedContextPack,
  redactor: Redactor,
  options?: GroundedGatewayPromptOptions,
): SentGroundedPrompt {
  const fitted = fitGroundedPrompt(
    question,
    pack,
    redactor,
    groundedPromptBuilder(options),
    options,
  );
  const expanded = expandFolderHistory(question, fitted, redactor, options);
  return {
    messages: expanded.messages,
    protectedSkill:
      options?.protectedSkill === undefined
        ? undefined
        : markdownSkillPromptUsage(options.protectedSkill, {
            tokenAccounting: options.tokenAccounting,
            maxInputTokens: options.modelInputTokensMax ?? pack.budget.modelInputTokensMax,
          }),
    sentEvidencePacks: [fitted.pack],
    withoutSources: buildRawGroundedGatewayMessages(
      expanded.question,
      { ...fitted.pack, files: [] },
      redactor,
      -1,
      options,
    ),
    sentReferenceCount: promptExcerptCount([fitted.pack]),
    availableReferenceCount: promptExcerptCount([pack]),
  };
}

export function packBudgetSummary(pack: ConnectedContextPack): string {
  const { usage, budget } = pack;
  return [
    `search calls ${String(usage.searchCalls)}/${String(budget.searchCallsMax)}`,
    budget.filesReadMax === null
      ? `files read ${String(usage.filesRead)}`
      : `files read ${String(usage.filesRead)}/${String(budget.filesReadMax)}`,
    `excerpt bytes ${String(usage.excerptBytes)}/${String(budget.excerptBytesMax)}`,
    `model input tokens ${String(usage.modelInputTokens)}/${String(budget.modelInputTokensMax)}`,
    `model output tokens ${String(usage.modelOutputTokens)}/${String(budget.modelOutputTokensMax)}`,
    `rerank calls ${String(usage.rerankCalls)}/${String(budget.rerankCallsMax)}`,
    // The configured limit only: the measured search time depends on machine load, and as prompt
    // text it changed the fitted evidence of an otherwise identical request (#4335).
    budget.elapsedMsMax === null
      ? "search time limit none"
      : `search time limit ${String(budget.elapsedMsMax)} ms`,
  ].join("; ");
}

export function evidenceLines(pack: ConnectedContextPack, redactor: Redactor): readonly string[] {
  const lines: string[] = [];
  for (const file of pack.files) {
    lines.push(`File: ${redactedString(redactor, file.scopePath)}`);
    const excerpts = file.excerpts.filter((excerpt) => excerpt.content.length > 0);
    if (excerpts.length === 0) {
      lines.push("- No excerpt content was available for this selected file.");
      continue;
    }
    for (const excerpt of excerpts) {
      const citation = formatLineRange({
        scopePath: excerpt.atom.scopePath,
        lineRange: excerpt.atom.lineRange,
        score: excerpt.atom.score,
        stableId: excerpt.atom.stableId,
      });
      const documentFormat = documentFormatForAtom(excerpt.atom);
      const label =
        documentFormat === undefined
          ? "Evidence"
          : `Document evidence (${documentFormat.toUpperCase()}, extracted text)`;
      lines.push(
        `- ${label} ${redactedString(redactor, citation)} (score ${excerpt.atom.score.toFixed(2)}):`,
        evidenceProvenanceLine(excerpt.atom.provenance, redactor),
        "```",
        promptSafeExcerptText(
          numberedEvidenceText(redactedString(redactor, excerpt.content), excerpt.atom.lineRange),
        ),
        "```",
      );
    }
  }
  if (lines.length === 0) {
    lines.push("No evidence excerpts were selected for this question.");
  }
  return lines;
}

/** Retrieval provenance describes selection, not proof that a requested literal occurs. */
export function evidenceProvenanceLine(
  provenance: EvidenceAtom["provenance"],
  redactor: Redactor,
): string {
  const label = hasSemanticContext(provenance)
    ? "Related semantic context (not verified as an exact literal match)"
    : "Retrieval provenance";
  return `${label}: ${provenance.kind}; tool: ${redactedString(redactor, provenance.tool)}.`;
}

/** Line annotations belong to the prompt; source content and citation ranges remain unchanged. */
export function numberedEvidenceText(content: string, range: EvidenceAtom["lineRange"]): string {
  if (range === undefined || content.length === 0) return content;
  return content
    .split("\n")
    .slice(0, range.endLine - range.startLine + 1)
    .map((line, index) => `${String(range.startLine + index)} | ${line}`)
    .join("\n");
}

/** Closed canonical counts disclose unavailable evidence without revealing excluded paths. */
export function omissionReasonLines(pack: ConnectedContextPack): readonly string[] {
  const omittedCounts = connectedContextOmittedCounts(pack);
  const counts = Object.entries(omittedCounts).filter(([, count]) => count > 0);
  const reasons =
    counts.length === 0
      ? []
      : [
          "Known omission reason counts (metadata only, not file-content evidence):",
          ...counts.map(([reason, count]) => `- ${reason}: ${String(count)}`),
        ];
  const unavailable = omittedCounts["tool-unavailable"];
  const coverage = pack.diagnostics?.coverage;
  return [
    ...reasons,
    ...(unavailable > 0
      ? [`Candidate file evidence unavailable for reading/retrieval: ${String(unavailable)}.`]
      : []),
    ...(coverage === undefined
      ? []
      : [
          `Current traversal incomplete: ${String(coverage.incomplete)}; reasons: ${coverage.reasons.join(", ") || "none"}.`,
        ]),
  ];
}

function allowedSizeExclusionPaths(pack: ConnectedContextPack): readonly string[] {
  const paths = pack.omitted
    .filter(
      (entry) =>
        entry.reason === "size-exceeded" &&
        isValidScopePath(entry.scopePath, { mustBeRelative: true }) &&
        stripUnsafeFormatChars(entry.scopePath) === entry.scopePath,
    )
    .map((entry) => entry.scopePath)
    .filter((path) => isValidScopePath(path, { mustBeRelative: true }) && !isDenied(path));
  return [...new Set(paths)];
}

// The existing pack owns eligibility decisions. Project only safe omission metadata, never
// unread file bodies; bound prompt bytes without changing which files retrieval inspects.
const MAX_SIZE_EXCLUSION_PATH_BYTES = 4096;

export function sizeExclusionLines(
  pack: ConnectedContextPack,
  redactor: Redactor,
  pathByteLimit = MAX_SIZE_EXCLUSION_PATH_BYTES,
): readonly string[] {
  if (pathByteLimit < 0) return [];
  const paths = allowedSizeExclusionPaths(pack);
  const total =
    pack.omittedCounts === undefined
      ? paths.length
      : connectedContextOmittedCounts(pack)["size-exceeded"];
  if (total === 0) return [];
  const lines = [
    "Known file-size exclusions (metadata only, not file-content evidence):",
    `Files excluded by file-size policy: ${String(total)}.`,
  ];
  let pathBytes = 0;
  let listed = 0;
  for (const path of paths) {
    const line = `- omitted path: ${JSON.stringify(redactedString(redactor, path))}; reason=size-exceeded`;
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    if (pathBytes + bytes > Math.min(pathByteLimit, MAX_SIZE_EXCLUSION_PATH_BYTES)) break;
    lines.push(line);
    pathBytes += bytes;
    listed += 1;
  }
  if (listed < total)
    lines.push(`Additional excluded paths not listed: ${String(total - listed)}.`);
  lines.push(
    "These files were not read as evidence. Do not infer their contents or invent line references.",
  );
  return lines;
}

export function uncertaintyLines(
  pack: ConnectedContextPack,
  redactor: Redactor,
): readonly string[] {
  if (pack.uncertainty.length === 0) return ["None."];
  return pack.uncertainty.map(
    (marker) => `- ${marker.kind}: ${redactedString(redactor, marker.claim)}`,
  );
}

// The grounded system message is shared verbatim by the single-source and multi-source (#532)
// paths so both apply the identical capability, untrusted-evidence, citation and no-secret rules.
// GROUNDED_SYSTEM_PROMPT now lives in the dependency-free ./grounded-prompt.js leaf (re-exported
// here for back-compat) so the hybrid path can interpolate it without a circular-import TDZ.
export { GROUNDED_SYSTEM_PROMPT } from "./grounded-prompt.js";

function buildRawGroundedGatewayMessages(
  question: string,
  pack: ConnectedContextPack,
  redactor: Redactor,
  omissionPathBytes: number | undefined,
  options: GroundedGatewayPromptOptions = {},
): readonly GatewayChatMessage[] {
  const { ownAssessmentPolicy, protectedSkill, contentRedaction, gitHubUnavailableNotice } =
    options;
  const safeQuestion = redactedString(redactor, question);
  const userContent = [
    "Connected repository context pack:",
    `- schemaVersion: ${pack.schemaVersion}`,
    `- stableId: ${redactedString(redactor, pack.stableId)}`,
    `- scope kind: ${pack.scope.kind}`,
    `- query kind: ${pack.query.kind}`,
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
    "User question:",
    safeQuestion,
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

export function buildGroundedGatewayMessages(
  question: string,
  pack: ConnectedContextPack,
  redactor: Redactor,
  options?: GroundedGatewayPromptOptions,
): readonly GatewayChatMessage[] {
  return promptBudgetedMessages(question, pack, redactor, groundedPromptBuilder(options), options);
}

function groundedPromptBuilder(options?: GroundedGatewayPromptOptions): GroundedPromptBuilder {
  return (question, pack, redactor, omissionPathBytes): readonly GatewayChatMessage[] =>
    buildRawGroundedGatewayMessages(question, pack, redactor, omissionPathBytes, options);
}

interface GroundedGatewayAnswerContext {
  readonly purpose?: GroundedSynthesisPurpose | undefined;
  readonly userMessageId: string | undefined;
  readonly assistantReferences: NonNullable<OrchestratorInput["assistantReferents"]>;
  readonly synthesis: GroundedSynthesisCallBudget;
  readonly deps: UiHandlerDeps;
  readonly model: ModelPort;
  readonly modelId: string;
  readonly signal: AbortSignal;
  readonly correlationId: string | undefined;
  readonly tokenAccounting: ContextProfile["tokenAccounting"];
}

function createGatewayAnswerer(
  deps: UiHandlerDeps,
  model: ModelPort,
  modelId: string,
  signal: AbortSignal,
  correlationId: string | undefined,
  tokenAccounting: ContextProfile["tokenAccounting"],
  turn: {
    readonly assistantReferences: OrchestratorInput["assistantReferents"];
    readonly userMessageId: string | undefined;
  },
): GroundedAnswerer {
  const synthesis = createGroundedSynthesisCallBudget();
  const ctx = {
    deps,
    model,
    modelId,
    signal,
    correlationId,
    tokenAccounting,
    synthesis,
    assistantReferences: turn.assistantReferences ?? [],
    userMessageId: turn.userMessageId,
  };
  return {
    completedSynthesisCalls: synthesis.completed,
    remainingSynthesisCalls: synthesis.remaining,
    pendingSynthesisUsage: synthesis.pendingUsage,
    takeFailedSynthesisUsage: synthesis.takeUsage,
    reservedSynthesisOutputTokens: synthesis.reservedOutputTokens,
    logicalSynthesisOutputTokens: synthesis.logicalOutputTokens,
    answer: (question, pack, options) => gatewayGroundedAnswer(ctx, question, pack, options ?? {}),
    repair: (question, pack, original, options) =>
      gatewayGroundedAnswer(
        { ...ctx, purpose: "citation-repair" },
        `${question}\n\n${buildCitationRepairPrompt(original)}`,
        pack,
        options,
      ),
  };
}

function groundedAnswerContextSignal(
  ctx: GroundedGatewayAnswerContext,
  options: GroundedAnswerOptions,
): GroundedGatewayAnswerContext {
  const signals = [ctx.signal, ...(options.signal === undefined ? [] : [options.signal])];
  if (options.deadlineAtMs !== undefined && Number.isFinite(options.deadlineAtMs)) {
    signals.push(AbortSignal.timeout(Math.max(1, Math.ceil(options.deadlineAtMs - Date.now()))));
  }
  return { ...ctx, signal: AbortSignal.any(signals) };
}

async function gatewayGroundedAnswer(
  ctx: GroundedGatewayAnswerContext,
  question: string,
  pack: ConnectedContextPack,
  options: GroundedAnswerOptions,
): Promise<GroundedAnswerResult> {
  ctx = groundedAnswerContextSignal(ctx, options);
  ensureNotCancelled(ctx.signal);
  const remainingBefore = ctx.synthesis.remaining();
  const reservedBefore = ctx.synthesis.reservedOutputTokens();
  const completedBefore = ctx.synthesis.completed();
  const attempt = await groundedGatewayWindowAttempt(ctx, question, pack, options);
  if (attempt.response === undefined)
    return {
      content: connectedSearchNoEvidenceAnswer(options.currentQuestion ?? question),
      ...settledSynthesisFields(ctx, remainingBefore, reservedBefore, completedBefore),
      modelInvoked: false,
      noEvidence: true,
      sentEvidencePacks: attempt.sent.sentEvidencePacks ?? [],
      filesInPrompt: 0,
    };
  const response = attempt.response;
  assertUsableAssistantContent(response.content.trim(), ctx.modelId);
  return {
    content: response.content.trim(),
    ...settledSynthesisFields(ctx, remainingBefore, reservedBefore, completedBefore),
    finishReason: response.finishReason,
    modelInvoked: true,
    // On a folder tool turn the model also received the lines it read through the tool.
    sentEvidencePacks: answerEvidencePacks(
      attempt.sent.sentEvidencePacks ?? [],
      pack,
      ctx.deps.chatToolTurn?.connectedFolder?.returnedWindows() ?? [],
    ),
    ...sentPromptContextField(
      attempt.sent,
      response,
      currentContextProfileForModel(ctx.deps, ctx.modelId),
    ),
  };
}

interface GroundedGatewayAttemptResult {
  readonly sent: SentGroundedPrompt;
  readonly response?: NormalizedResponse;
}

function groundedGatewayWindowAttempt(
  ctx: GroundedGatewayAnswerContext,
  question: string,
  pack: ConnectedContextPack,
  options: GroundedAnswerOptions,
): Promise<GroundedGatewayAttemptResult> {
  let sent: SentGroundedPrompt | undefined;
  return withAdoptedContextWindowRetry(
    ctx.deps,
    {
      modelId: ctx.modelId,
      surface: "grounded",
      correlationId: ctx.correlationId,
      settleRetryFailure: (error, originalFailure) => {
        if (sent === undefined) return undefined;
        const response = ctx.deps.chatToolTurn?.settleRetryFailure(
          error,
          originalFailure,
          ctx.modelId,
          ctx.signal,
        );
        return response === undefined ? undefined : { sent, response };
      },
    },
    (attempt) =>
      groundedGatewayAttempt(
        ctx,
        question,
        pack,
        { ...options, retryFollows: attempt.retryFollows },
        (selected) => {
          if (!attempt.retrying) sent = selected;
        },
      ),
  );
}

function settledSynthesisFields(
  ctx: GroundedGatewayAnswerContext,
  remainingBefore: number,
  reservedBefore: number,
  completedBefore: number,
): Pick<
  GroundedAnswerResult,
  "usage" | "synthesisCallCount" | "completedSynthesisCallCount" | "synthesisReservedOutputTokens"
> {
  return {
    usage: ctx.synthesis.takeUsage(),
    synthesisCallCount: remainingBefore - ctx.synthesis.remaining(),
    completedSynthesisCallCount: ctx.synthesis.completed() - completedBefore,
    synthesisReservedOutputTokens: ctx.synthesis.reservedOutputTokens() - reservedBefore,
  };
}

function groundedRemainingOptions(
  ctx: GroundedGatewayAnswerContext,
  pack: ConnectedContextPack,
  options: GroundedAnswerOptions,
): GroundedAnswerOptions {
  const pending = ctx.synthesis.pendingUsage();
  return {
    ...options,
    modelInputTokensMax: options.modelInputTokensMax ?? pack.budget.modelInputTokensMax,
    modelOutputTokensMax: Math.max(
      0,
      (options.modelOutputTokensMax ?? pack.budget.modelOutputTokensMax) - pending.completionTokens,
    ),
  };
}

function synthesisHistory(ctx: GroundedGatewayAnswerContext): GroundedHistoryPlan | undefined {
  return ctx.purpose === "citation-repair" ? undefined : ctx.deps.groundedHistory;
}

async function groundedGatewayAttempt(
  ctx: GroundedGatewayAnswerContext,
  question: string,
  pack: ConnectedContextPack,
  options: GroundedAnswerOptions,
  observeSent: (sent: SentGroundedPrompt) => void,
): Promise<GroundedGatewayAttemptResult> {
  if (ctx.synthesis.remaining() <= 0)
    throw new CallerAttemptAdmissionError("Grounded synthesis attempt allowance exhausted");
  const remaining = groundedRemainingOptions(ctx, pack, options);
  const promptOptions = groundedPromptOptions(ctx.deps, ctx.modelId, ctx.tokenAccounting);
  const sent = fittedGroundedGatewayPrompt(question, pack, currentContentRedactor(ctx.deps), {
    ...promptOptions,
    historyPlan: synthesisHistory(ctx),
    protectedSkill:
      ctx.userMessageId === undefined
        ? undefined
        : ctx.deps.store.markdownSkills.forTurn(ctx.userMessageId),
    requiredEvidencePaths: options.requiredEvidencePaths,
    requiredEvidenceAtomIds: assistantReferenceExcerptIds(pack, ctx.assistantReferences),
    callerInputTokensMax: remaining.modelInputTokensMax ?? pack.budget.modelInputTokensMax,
  });
  observeSent(sent);
  if (!requiredEvidenceSent(sent, options.requiredEvidencePaths)) return { sent };
  if (
    sent.sentReferenceCount === 0 &&
    options.answerOnlyContextAvailable !== true &&
    promptOptions.ownAssessmentPolicy !== "allowed"
  )
    return { sent };
  if ((remaining.modelOutputTokensMax ?? 0) <= 0) return { sent };
  const response = await dispatchGroundedSynthesis(ctx, sent, pack, options, remaining);
  return { sent, response };
}

async function dispatchGroundedSynthesis(
  ctx: GroundedGatewayAnswerContext,
  sent: SentGroundedPrompt,
  pack: ConnectedContextPack,
  original: GroundedAnswerOptions,
  remaining: GroundedAnswerOptions,
): Promise<NormalizedResponse> {
  assertGroundedGatewayDispatchActive(ctx, original);
  assertCitationRepairTurnActive(ctx.purpose, ctx.deps.chatToolTurn);
  logGroundedPromptSelection(
    ctx.correlationId,
    sent,
    remaining.modelInputTokensMax ?? 0,
    ctx.tokenAccounting,
  );
  assertGroundedGatewayDispatchActive(ctx, original);
  const tracker = createGroundedSynthesisAttemptAdmission(ctx.synthesis, {
    inputTokensMax: original.modelInputTokensMax ?? pack.budget.modelInputTokensMax,
    outputTokensMax: original.modelOutputTokensMax ?? pack.budget.modelOutputTokensMax,
    signal: ctx.signal,
    deadlineAtMs: original.deadlineAtMs,
    retryFollows: original.retryFollows,
  });
  const promptTokens = countGatewayPromptTokens({ messages: sent.messages }, ctx.tokenAccounting);
  try {
    const response = await callGroundedSynthesisModel(
      ctx.model,
      {
        modelId: ctx.modelId,
        messages: sent.messages,
        stream: false,
        maxOutputTokens: remaining.modelOutputTokensMax,
        logContext: { correlationId: ctx.correlationId },
        attemptAdmission: tracker.admission,
      },
      ctx.signal,
      tracker,
      ctx.deps.chatToolTurn,
      requiresObservedToolResult(ctx.deps, sent.sentReferenceCount),
      { purpose: ctx.purpose, evidenceSources: sentEvidenceSources(sent.sentReferenceCount) },
    );
    ctx.synthesis.recordCompleted();
    tracker.settleFallback(promptTokens, response.usage);
    return response;
  } catch (error_) {
    tracker.settleFallbackFailure(promptTokens, error_);
    throw error_;
  }
}

function assertGroundedGatewayDispatchActive(
  ctx: GroundedGatewayAnswerContext,
  options: GroundedAnswerOptions,
): void {
  ensureNotCancelled(ctx.signal);
  if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
    throw new CallerDeadlineError("Grounded synthesis deadline elapsed before gateway admission");
  }
}

function requiredEvidenceSent(sent: SentGroundedPrompt, paths: readonly string[] = []): boolean {
  const present = new Set(
    sent.sentEvidencePacks?.flatMap((pack) =>
      pack.files
        .filter((file) => file.excerpts.some((excerpt) => excerpt.content.length > 0))
        .map((file) => file.scopePath),
    ),
  );
  return paths.every((path) => present.has(path));
}

// The input budget of one attempt, read from the model's current capability.
export function groundedPromptOptions(
  deps: UiHandlerDeps,
  modelId: string,
  tokenAccounting: ContextProfile["tokenAccounting"],
): GroundedGatewayPromptOptions {
  const modelInputTokensMax = groundedPromptInputTokensForCapability(chatCapability(deps, modelId));
  return {
    ownAssessmentPolicy: currentOwnAssessmentPolicy(deps),
    contentRedaction: deploymentContentPolicy(deps),
    gitHubUnavailableNotice: deps.chatGitHubUnavailableNotice,
    ...(modelInputTokensMax === undefined ? {} : { modelInputTokensMax }),
    ...(tokenAccounting === undefined ? {} : { tokenAccounting }),
  };
}

function sentPromptContextField(
  sent: SentGroundedPrompt | undefined,
  response: NormalizedResponse,
  profile: ContextProfile | undefined,
): Pick<GroundedAnswerResult, "promptContext"> {
  return sent === undefined
    ? {}
    : { promptContext: sentPromptContext(sent, response.usage.promptTokens, profile) };
}

function resolveGroundedAnswerModel(
  deps: UiHandlerDeps,
  modelId: string,
  readinessAdmission: ConversationReadinessAdmission,
): ModelPort | RouteResult {
  const resolvedModel = deps.modelPortFactory(modelId);
  if (resolvedModel === undefined) {
    return { status: 400, body: errorBody("NO_MODEL", "No model provider is configured.") };
  }
  return withConversationReadinessAdmission(
    withChatOutageWindow(withChatContentPolicy(deps, resolvedModel)),
    modelId,
    readinessAdmission,
    deps,
  );
}

interface DefaultRunnerContext {
  readonly userMessageId: string | undefined;
  readonly refreshDocuments: SemanticRefreshDocumentBudget;
  readonly deps: UiHandlerDeps;
  readonly modelId: string;
  readonly signal: AbortSignal;
  readonly contextProfile: UiHandlerDeps["contextProfile"];
  readonly model: ModelPort;
  readonly entailmentStage: EntailmentStage | undefined;
  readonly correlationId: string | undefined;
}

// Split out of defaultRunner to keep it within the line budget: the actual GroundedRunner closure
// invoked once per exploration input.
/** The deployment policies one grounded exploration runs under, all read from this deps graph. */
function groundedExplorationPolicies(deps: UiHandlerDeps): {
  readonly ownAssessmentPolicy: ReturnType<typeof currentOwnAssessmentPolicy>;
  readonly contentRedaction: ContentRedactionPolicy;
  readonly contentSecrets: () => readonly string[];
  readonly followUpConfigurationDisposition: ReturnType<
    typeof connectedFollowUpConfiguration
  >["disposition"];
} {
  return {
    ownAssessmentPolicy: currentOwnAssessmentPolicy(deps),
    contentRedaction: deploymentContentPolicy(deps),
    contentSecrets: () => currentRedactionSecrets(deps),
    followUpConfigurationDisposition: connectedFollowUpConfiguration(
      deps.env.KEIKO_CONNECTED_FOLLOW_UP_PASSES_MAX,
    ).disposition,
  };
}

function runDefaultGroundedExploration(
  runnerCtx: DefaultRunnerContext,
  input: OrchestratorInput,
): Promise<OrchestratorOutput> {
  const { deps, modelId, signal, contextProfile, model, entailmentStage } = runnerCtx;
  const budgetedInput = {
    ...input,
    budget: input.budget ?? modelWindowAwareBudget(deps, modelId),
  };
  const contextPackReranker = configuredContextPackRerankerFor(
    deps,
    budgetedInput.query,
    signal,
    budgetedInput.budget.excerptBytesMax,
  );
  const semanticLease = configuredGroundedSemanticRequest(
    deps,
    budgetedInput.workspaceRoot,
    runnerCtx.refreshDocuments,
  );
  return runGroundedExploration(budgetedInput, {
    ...groundedExplorationPolicies(deps),
    reliableCitationBehaviour: citationBehaviourFor(deps, modelId),
    observeCitationBehaviour: citationBehaviourObserverFor(deps, modelId, runnerCtx.correlationId),
    toolTurn: deps.chatToolTurn,
    answerer: createGatewayAnswerer(
      deps,
      model,
      modelId,
      signal,
      runnerCtx.correlationId,
      contextProfile?.tokenAccounting,
      { assistantReferences: input.assistantReferents, userMessageId: runnerCtx.userMessageId },
    ),
    nowMs: Date.now,
    signal,
    // ADR-0173 D5: the same id the Gateway answerer above already carries, so a git-history read
    // that failed during THIS ask is joinable to it in `server.log`.
    correlationId: runnerCtx.correlationId,
    microIndex: microIndexForGroundedScope(budgetedInput.scope, Date.now),
    workspaceIndexForRoot: deps.workspaceIndexForRoot,
    ...(contextPackReranker === undefined ? {} : { contextPackReranker }),
    repoSemanticSearchProviderFor: semanticLease.providerFor,
    diagnostics: deps.diagnostics,
    onRetrieved: folderDeliveryObserver(deps),
    ...(entailmentStage === undefined ? {} : { entailmentStage }),
    // ADR-0055 D1/D5 (PR4-W1): thread the provisioned profile so the diagnostics observer fires
    // on the assembled pack. exactOptionalPropertyTypes — omit the key entirely when absent so
    // the legacy no-profile path stays byte-identical (observer guard never sees a key).
    ...(contextProfile === undefined ? {} : { contextProfile }),
  }).finally(() => {
    semanticLease.close();
  });
}

function defaultRunner(
  deps: UiHandlerDeps,
  modelId: string,
  readinessAdmission: ConversationReadinessAdmission,
  signal: AbortSignal,
  contextProfile: UiHandlerDeps["contextProfile"],
  correlationId: string | undefined,
  userMessageId?: string,
): GroundedRunner | RouteResult {
  const model = resolveGroundedAnswerModel(deps, modelId, readinessAdmission);
  if ("status" in model) return model;
  // Knowledge M1.2 (#2563): the folder grounded-ask has no knowledge capsule, so entailment is
  // governed only by whether a compatible judge model is configured (empty capsules ⇒ no policy to
  // deny). Undefined ⇒ the stage is inert and the assembled pack is byte-identical to today.
  const entailmentStage = createEntailmentStage(
    deps,
    [],
    modelId,
    // The request's correlation, so the verdict line joins the ask (PR #3678 review).
    { diagnostics: deps.diagnostics, correlationId },
    signal,
  );
  const runnerCtx: DefaultRunnerContext = {
    refreshDocuments: createSemanticRefreshDocumentBudget(deps),
    deps,
    modelId,
    signal,
    contextProfile,
    model: withMarkdownSkillAdmission(
      model,
      deps.store.markdownSkills,
      userMessageId,
      deps.markdownSkillAuthority,
    ),
    userMessageId,
    entailmentStage,
    correlationId,
  };
  return (input: OrchestratorInput): Promise<OrchestratorOutput> =>
    runDefaultGroundedExploration(runnerCtx, input);
}

// ─── Citation projection ──────────────────────────────────────────────────────

export function redactString(redactor: Redactor, value: string): string {
  // GRD-001: strip Trojan-source / invisible format chars before redaction (see redactedString).
  return redactor(stripUnsafeFormatChars(value)) as string;
}

export function buildCitations(
  pack: ConnectedContextPack,
  redactor: Redactor,
): readonly GroundedEvidenceCitation[] {
  return buildPackCitations(pack, (value) => redactString(redactor, value));
}

export function buildAnswerCitations(
  pack: ConnectedContextPack,
  answerContent: string,
  redactor: Redactor,
): readonly GroundedEvidenceCitation[] {
  return projectAnswerCitations(pack, answerContent, (value) => redactString(redactor, value));
}

export function buildUncertainty(
  pack: ConnectedContextPack,
  redactor: Redactor,
): readonly GroundedUncertainty[] {
  // uncertainty.claim is the one wire-visible string sourced from the in-process pack that
  // can carry user-controlled text (e.g., excerpt fragments paraphrased into a confidence
  // marker). Production packs SHOULD be upstream-redacted (per ADR-0019), but the BFF still
  // applies the live-payload redactor as defense in depth so secret-shaped strings never
  // reach the browser even when the pack assembler skips its own redaction step.
  return pack.uncertainty.map((u) => ({
    kind: u.kind,
    claim: redactor(u.claim) as string,
  }));
}

// Knowledge M1.2 (#2563): run the injected entailment stage over the assembled answer's evidence
// packs and append any resulting markers (redacted, wire-projected) to the answer's uncertainty.
// Shared by the multi-source and hybrid paths so the wire projection lives in exactly one place.
// Generic over the concrete answer shape so each caller keeps its own type. Returns the answer
// unchanged when the stage produced nothing (the inert / byte-identical path).
export async function appendGroundedAnswerEntailment<
  A extends { readonly uncertainty: readonly GroundedUncertainty[] },
>(
  answer: A,
  stage: EntailmentStage,
  answerContent: string,
  packs: readonly ConnectedContextPack[],
  redactor: Redactor,
): Promise<A> {
  const markers = await stage.evaluate(answerContent, packs, Date.now());
  if (markers.length === 0) {
    return answer;
  }
  const projected: readonly GroundedUncertainty[] = markers.map((marker) => ({
    kind: marker.kind,
    claim: redactString(redactor, marker.claim),
  }));
  return { ...answer, uncertainty: [...answer.uncertainty, ...projected] };
}

/** Append shared-Judge results for exact prompt-selected numeric connector citations. */
export async function appendGroundedAnswerNumericEntailment<
  A extends { readonly uncertainty: readonly GroundedUncertainty[] },
>(
  answer: A,
  stage: EntailmentStage,
  answerContent: string,
  selectedEvidence: readonly NumericEntailmentEvidence[],
  redactor: Redactor,
): Promise<A> {
  const markers = await stage.evaluateNumeric(answerContent, selectedEvidence, Date.now());
  if (markers.length === 0) return answer;
  const projected: readonly GroundedUncertainty[] = markers.map((marker) => ({
    kind: marker.kind,
    claim: redactString(redactor, marker.claim),
  }));
  return { ...answer, uncertainty: [...answer.uncertainty, ...projected] };
}

// ─── Composition seam (test injection) ────────────────────────────────────────

// The seam lets the route's tests substitute a deterministic orchestrator runner without
// having to spin up a real workspace fixture for every wire-shape assertion. Production
// callers omit this seam and use the Model Gateway-backed default runner.
export type GroundedRunner = (input: OrchestratorInput) => Promise<OrchestratorOutput>;

function optionalWorkspaceFs(fs: WorkspaceFs | undefined): Pick<OrchestratorInput, "workspaceFs"> {
  return fs === undefined ? {} : { workspaceFs: fs };
}

// ─── Lookup helpers ───────────────────────────────────────────────────────────

// Epic #177 audit: the grounded-ask hot path scanned every project's chat list per request
// (O(projects × chats)). The chat id is unique across projects, so `UiStore.findChatById` is a
// single-row SELECT. This helper is kept (instead of inlining the store call) so callers can
// continue to depend on the deps surface rather than the store directly.
function findChatById(deps: UiHandlerDeps, chatId: string): Chat | undefined {
  return deps.store.findChatById(chatId);
}

// ─── Route worker (extracted to keep handleGroundedAsk under the LOC bound) ───

interface AskWorkerCtx extends GroundedRetrievalContinuityInput {
  readonly retrievalContent?: string | undefined;
  readonly chat: Chat;
  readonly scope: SelectedScope;
  readonly content: string;
  readonly answerContent: string;
  readonly answerOnlyContextAvailable: boolean;
  readonly clientTurnId?: string | undefined;
  readonly commitTurnId: string;
  readonly userMessage: ChatMessage;
  readonly modelId: string;
  readonly contextProfile: UiHandlerDeps["contextProfile"];
  readonly deps: UiHandlerDeps;
  readonly runner: GroundedRunner;
  readonly workspaceFs?: WorkspaceFs | undefined;
  readonly signal: AbortSignal;
  // ADR-0173 D5 — carried from PreparedGroundedAsk.correlationId so a GatewayError surfacing from
  // the runner (or a late cancellation) reaches its operator diagnostic joined to the request.
  readonly correlationId: string | undefined;
}

interface PreparedGroundedAsk {
  readonly onAdmitted?: ((message: ChatMessage) => void) | undefined;
  readonly onKnowledgeEmbeddingEpoch?: ((epoch: KnowledgeEmbeddingEpoch) => void) | undefined;
  readonly sourceScopeFingerprints?: ReadonlyMap<ChatConnectedScope, string>;
  readonly messageCountBeforeTurn?: number;
  readonly continuityStartedAt?: number;
  readonly continuity?: GroundedConversationContinuity | undefined;
  readonly historyQuestion?: (history: string) => string;
  readonly historyPlan?: GroundedHistoryPlan | undefined;
  readonly chat: Chat;
  readonly input: AskInput;
  readonly signal: AbortSignal;
  readonly request?: IncomingMessage | undefined;
  readonly commitTurnId?: string | undefined;
  readonly scopeIdentity?: string | undefined;
  readonly turnIdentityContent?: string | undefined;
  // What the person wrote, frozen before a long prompt is compacted: memory learns from and
  // recalls for these words, never for the model-written summary that replaces them in the answer.
  readonly spokenContent?: string | undefined;
  readonly memoryContext?: ConversationMemoryRuntimeContext | undefined;
  readonly userMessage?: ChatMessage | undefined;
  readonly memory?: GroundedMemoryPreparation | undefined;
  readonly modelId?: string | undefined;
  readonly readinessAdmission?: ConversationReadinessAdmission | undefined;
  // ADR-0173 D5: the request-scoped correlation id (RouteContext.correlationId), carried through
  // every `{ ...prepared, ... }` preparation stage so the model call at the bottom of the
  // orchestrator pipeline can stamp it into GatewayCallRequest.logContext.
  readonly correlationId?: string | undefined;
}

interface GroundedMemoryPreparation {
  readonly context: ConversationMemoryRuntimeContext;
  readonly result: ConversationMemoryResultWire;
  readonly answerOnlyContextAvailable: boolean;
}

function hasAnswerOnlyContext(prepared: PreparedGroundedAsk): boolean {
  return prepared.memory?.answerOnlyContextAvailable === true;
}

function canAnswerWithoutDataEvidence(prepared: PreparedGroundedAsk, deps: UiHandlerDeps): boolean {
  return hasAnswerOnlyContext(prepared) || deps.chatToolTurn !== undefined;
}

function admittedGroundedUser(prepared: PreparedGroundedAsk): ChatMessage {
  if (prepared.userMessage === undefined) {
    throw new Error("grounded ask was dispatched before its user turn was admitted");
  }
  return prepared.userMessage;
}

function groundedCommitTurnId(prepared: PreparedGroundedAsk): string {
  if (prepared.commitTurnId === undefined) {
    throw new Error("grounded ask was dispatched before its turn commit was admitted");
  }
  return prepared.commitTurnId;
}

function groundedReadinessAdmission(prepared: PreparedGroundedAsk): ConversationReadinessAdmission {
  if (prepared.readinessAdmission === undefined) {
    throw new Error("grounded ask was dispatched before model readiness admission");
  }
  return prepared.readinessAdmission;
}

function groundedModelId(prepared: PreparedGroundedAsk): string {
  if (prepared.modelId === undefined) {
    throw new Error("grounded ask was dispatched before model admission");
  }
  return prepared.modelId;
}

function groundedTurnIdentityContent(
  input: AskInput,
  scopeIdentity: string,
  memoryContext: ConversationMemoryRuntimeContext | undefined,
): string {
  if (input.modelId === undefined) {
    throw new Error("Grounded turn identity requires a frozen model.");
  }
  return canonicalChatTurnIdentityContent({
    routeKind: "grounded",
    ...(input.uiLanguage === "de" ? { uiLanguage: "de" } : {}),
    ...(input.githubReviewPublication === undefined
      ? {}
      : { githubReviewPublication: input.githubReviewPublication }),
    ...(input.expectedSkillSelectionRevision === undefined
      ? {}
      : { expectedSkillSelectionRevision: input.expectedSkillSelectionRevision }),
    content: input.content,
    modelId: input.modelId,
    groundingScopeIdentity: input.expectedGroundingScopeIdentity ?? scopeIdentity,
    memory: canonicalChatTurnMemorySemantics(input.memory, memoryContext),
  });
}

// No fallback to the prompt text: after compaction that is the model's summary, and memory must
// never learn or recall from it.
function groundedSpokenContent(prepared: PreparedGroundedAsk): string {
  if (prepared.spokenContent === undefined) {
    throw new Error("Grounded spoken content was not frozen before memory use.");
  }
  return prepared.spokenContent;
}

function frozenGroundedTurnIdentity(prepared: PreparedGroundedAsk): string {
  if (prepared.turnIdentityContent === undefined) {
    throw new Error("Grounded turn identity was not frozen before admission.");
  }
  return prepared.turnIdentityContent;
}

function freezeGroundedTurn(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): PreparedGroundedAsk | RouteResult {
  const scopeIdentity = deriveChatGroundingScopeIdentity(prepared.chat);
  const input: AskInput = {
    ...prepared.input,
    modelId: prepared.input.modelId ?? prepared.chat.selectedModel,
  };
  const memoryContext =
    input.memory === undefined
      ? undefined
      : resolveConversationMemoryContext(deps, prepared.chat.projectPath, prepared.chat.id);
  if (isRouteResult(memoryContext)) return memoryContext;
  return {
    ...prepared,
    input,
    scopeIdentity,
    memoryContext,
    spokenContent: input.content,
    turnIdentityContent: groundedTurnIdentityContent(
      input,
      canonicalChatTurnGroundingScopeIdentity(prepared.chat),
      memoryContext,
    ),
  };
}

function groundedScopeStillCurrent(prepared: PreparedGroundedAsk, deps: UiHandlerDeps): boolean {
  const current = deps.store.findChatById(prepared.chat.id);
  return (
    current !== undefined &&
    prepared.scopeIdentity !== undefined &&
    deriveChatGroundingScopeIdentity(current) === prepared.scopeIdentity
  );
}

// ADR-0056 W3: regulated EvidenceManifest.contextAssembly? producer for the grounded persist
// path. Returns the conditional-spread fragment for ConnectedContextEvidenceInput. The field is
// emitted ONLY when a ContextProfile was threaded for the active model AND the observer ran on
// this pack (pack.diagnostics?.contextBudget present — the same precondition the PR4 observer
// records). When either is absent the fragment is empty, so the manifest is byte-identical to
// today (exactOptionalPropertyTypes: omit, never set to undefined). Shared by all three grounded
// persist sites (single / multi-source / hybrid) so the gate logic cannot diverge.
export function groundedContextAssemblyInput(
  deps: Pick<UiHandlerDeps, "contextProfile">,
  pack: ConnectedContextPack,
): Pick<ConnectedContextEvidenceInput, "contextAssembly"> {
  const profile = deps.contextProfile;
  if (profile === undefined || pack.diagnostics?.contextBudget === undefined) {
    return {};
  }
  return { contextAssembly: deriveGroundedContextAssembly(pack, profile) };
}

// ADR-0057 D1: the path-free BFF wire-summary projection. Returns the same
// ContextAssemblyDiagnostics the evidence path derives (one shared derivation, no divergence) so
// buildGroundedAnswerContextPackSummary can project a counts-only contextSummary into the
// browser-visible wire shape. Gated identically to groundedContextAssemblyInput: present ONLY when
// a ContextProfile is active AND the observer ran (pack.diagnostics?.contextBudget). When absent
// the builder is called with three args and returns a byte-identical summary (no contextSummary).
export function groundedContextSummaryInput(
  deps: Pick<UiHandlerDeps, "contextProfile">,
  pack: ConnectedContextPack,
): ReturnType<typeof deriveGroundedContextAssembly> | undefined {
  const profile = deps.contextProfile;
  if (profile === undefined || pack.diagnostics?.contextBudget === undefined) {
    return undefined;
  }
  return deriveGroundedContextAssembly(pack, profile);
}

export function groundedEvidenceRunId(input: {
  readonly chatId: string;
  readonly clientTurnId?: string | undefined;
  readonly workspaceRoot: string;
  readonly sourceKind: "folder";
  readonly ordinal: number;
}): string {
  if (input.clientTurnId === undefined) return `grounded-${randomUUID()}`;
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "canonical-grounded-evidence-v1",
        input.chatId,
        input.clientTurnId,
        input.sourceKind,
        input.workspaceRoot,
        input.ordinal,
      ]),
    )
    .digest("hex");
  return `grounded-${digest}`;
}

export function registerGroundedTurn(record: GroundedTurnRecord, clientTurnId?: string): void {
  if (clientTurnId === undefined) {
    rememberGroundedTurn(record);
  } else {
    stageGroundedTurn(record);
  }
}

function persistGroundedAuditEvidence(
  workerCtx: AskWorkerCtx,
  output: OrchestratorOutput,
  citationCount: number,
): string {
  const pack = withSentEvidenceInventory(output.pack, output.sentEvidencePacks);
  const finishedAt = Date.now();
  const startedAt = Math.max(0, finishedAt - output.elapsedMs);
  const runId = groundedEvidenceRunId({
    chatId: workerCtx.chat.id,
    clientTurnId: workerCtx.clientTurnId,
    workspaceRoot: workerCtx.scope.workspaceRoot,
    sourceKind: "folder",
    ordinal: 0,
  });
  persistConnectedContextEvidence(
    {
      runId,
      modelId: workerCtx.modelId,
      // Epic #532 audit (L1): record the root that was ACTUALLY searched. For a connected external
      // folder scope.workspaceRoot is cs.root, not chat.projectPath — the evidence ledger must name
      // the real grounding root so the audit trail is honest about which tree produced the answer.
      workspaceRoot: workerCtx.scope.workspaceRoot,
      chatId: workerCtx.chat.id,
      sourceScopeFingerprint: groundedSourceScopeFingerprint(output.pack.scope),
      followUp: output.followUp,
      completedSynthesisCallCount: output.completedSynthesisCallCount,
      plan: output.plan,
      pack,
      retrievedFileCount: output.pack.files.length,
      citationCount,
      elapsedMs: output.elapsedMs,
      startedAt,
      finishedAt,
      ...groundedContextAssemblyInput({ contextProfile: workerCtx.contextProfile }, pack),
    },
    {
      store: workerCtx.deps.evidenceStore,
      env: workerCtx.deps.env,
      // Epic #177 audit: read the LIVE gateway-derived secrets list so apiKey/baseUrl values
      // added via the runtime PATCH /api/gateway/config path are scrubbed by the evidence
      // persister. `deps.redactionSecrets` is the startup snapshot frozen by buildUiHandlerDeps.
      additionalSecrets: currentRedactionSecrets(workerCtx.deps),
      costClassResolver: resolveCostClass,
      onRetentionDeleted: evidenceRetentionObserver("grounded-qa"),
    },
  );
  return runId;
}

async function runAsk(workerCtx: AskWorkerCtx): Promise<RouteResult> {
  const { content, deps } = workerCtx;
  const query = buildQuery(workerCtx.retrievalContent ?? content, () => Date.now());
  const output = await runGroundedRunner(workerCtx, query);
  if (isRouteResult(output)) return output;
  const validationFailure = inspectGroundedPack(output.pack, {
    deps,
    correlationId: workerCtx.correlationId,
    outcome: "request-failed",
  });
  if (validationFailure !== undefined) {
    return internalError(GROUNDED_PACK_VALIDATION_MESSAGE, workerCtx.correlationId);
  }
  const cancelResult = ensureRouteNotCancelled(workerCtx.signal, deps, workerCtx.correlationId);
  if (cancelResult !== undefined) return cancelResult;
  return finalizeGroundedAnswer(workerCtx, output);
}

function registerSingleGroundedTurn(
  workerCtx: AskWorkerCtx,
  output: OrchestratorOutput,
  assistantMessageId: string,
  evidenceRunId: string | undefined,
): void {
  registerGroundedTurn(
    {
      assistantMessageId,
      chatId: workerCtx.chat.id,
      workspaceRoot: output.pack.scope.workspaceRoot,
      ...(evidenceRunId === undefined ? {} : { evidenceRunId }),
      packs: [output.pack],
    },
    workerCtx.commitTurnId,
  );
}

function singleAnswerEvidenceDeclaration(
  output: OrchestratorOutput,
): GroundedAnswerEvidenceDeclaration {
  return {
    ...(output.citationBehaviour === undefined
      ? {}
      : { citationBehaviour: output.citationBehaviour }),
    ...(output.answerKind === undefined ? {} : { answerKind: output.answerKind }),
    ...(output.insufficiencyDeclarations === undefined
      ? {}
      : { insufficiencyDeclarations: output.insufficiencyDeclarations }),
  };
}

function singleAnswerContextSummary(
  workerCtx: AskWorkerCtx,
  output: OrchestratorOutput,
  citationCount: number,
): ReturnType<typeof buildGroundedAnswerContextPackSummary> {
  return buildGroundedAnswerContextPackSummary(
    output.pack,
    citationCount,
    output.elapsedMs,
    groundedContextSummaryInput({ contextProfile: workerCtx.contextProfile }, output.pack),
    output.filesInPrompt === undefined ? undefined : { filesInPrompt: output.filesInPrompt },
  );
}

// Persists the exchange, projects citations/uncertainty, and assembles the wire answer for a
// single-source folder ask. Split out of runAsk to keep both under the LOC bound.
function finalizeGroundedAnswer(workerCtx: AskWorkerCtx, output: OrchestratorOutput): RouteResult {
  const { chat, content, deps } = workerCtx;
  const userContent = redactString(currentContentRedactor(deps), content);
  const assistantContent = redactString(currentContentRedactor(deps), output.assistantContent);
  // Citation checks follow model invocation, including answer-only context. Evidence persistence
  // and grounded-turn registration follow source availability so an ungrounded model answer can
  // never be mislabeled as durable source evidence.
  const sourceEvidenceAvailable = output.noEvidence !== true;
  const modelInvoked = output.modelInvoked ?? sourceEvidenceAvailable;
  const citations = modelInvoked
    ? buildAnswerCitations(
        singleSentEvidencePack(output, output.pack),
        output.assistantContent,
        currentContentRedactor(deps),
      )
    : [];
  const evidenceRunId = sourceEvidenceAvailable
    ? persistGroundedAuditEvidence(workerCtx, output, citations.length)
    : undefined;
  const [userMessage, assistantMessage] = persistGroundedExchange(
    deps,
    chat.id,
    userContent,
    assistantContent,
    workerCtx.userMessage,
  );
  const answer: GroundedAnswer = withToolResultsAsSource(
    {
      groundingKind: "connected-context",
      userMessageId: userMessage.id,
      assistantMessageId: assistantMessage.id,
      ...(evidenceRunId === undefined ? {} : { evidenceRunId }),
      content: assistantMessage.content,
      ...singleAnswerEvidenceDeclaration(output),
      citations,
      uncertainty: buildUncertainty(output.pack, currentContentRedactor(deps)),
      omittedCount: connectedContextOmittedCount(output.pack),
      elapsedMs: output.elapsedMs,
      contextPack: singleAnswerContextSummary(workerCtx, output, citations.length),
      ...(modelInvoked && output.promptContext !== undefined
        ? { promptContext: output.promptContext }
        : {}),
    },
    deps.chatToolTurn,
  );
  deps.store.attachGroundedAnswer(assistantMessage.id, answer);
  if (sourceEvidenceAvailable) {
    registerSingleGroundedTurn(workerCtx, output, assistantMessage.id, evidenceRunId);
  }
  return { status: 200, body: answer };
}

function isRouteResult(value: unknown): value is RouteResult {
  return typeof value === "object" && value !== null && "status" in value;
}

function ensureRouteNotCancelled(
  signal: AbortSignal,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult | undefined {
  try {
    ensureNotCancelled(signal);
    return undefined;
  } catch (error) {
    const gatewayResult = mappedGatewayError(error, deps, correlationId);
    if (gatewayResult !== undefined) return gatewayResult;
    throw error;
  }
}

async function runGroundedRunner(
  workerCtx: AskWorkerCtx,
  query: RetrievalQuery,
): Promise<OrchestratorOutput | RouteResult> {
  const { answerContent, scope, runner } = workerCtx;
  try {
    ensureNotCancelled(workerCtx.signal);
    // Epic #532 — ground against the scope's own root (a folder that may live outside the chat's
    // project), not the chat projectPath. buildSelectedScope set scope.workspaceRoot = cs.root ??
    // chat.projectPath, so a connected external folder resolves correctly.
    const output = await runner({
      scope,
      query,
      ...groundedRetrievalContinuityFields(workerCtx, scope),
      answerQuestion: answerContent,
      currentQuestion: workerCtx.content,
      answerOnlyContextAvailable: workerCtx.answerOnlyContextAvailable,
      workspaceRoot: scope.workspaceRoot,
      ...optionalWorkspaceFs(workerCtx.workspaceFs),
    });
    ensureNotCancelled(workerCtx.signal);
    return output;
  } catch (error) {
    if (error instanceof ClarificationNeededError) {
      return clarificationRequest(clarificationUserMessage(error));
    }
    const validationResult = mappedContextPackValidationError(
      error,
      workerCtx.deps,
      workerCtx.correlationId,
    );
    if (validationResult !== undefined) return validationResult;
    const workspaceResult = mappedWorkspaceError(error, { correlationId: workerCtx.correlationId });
    if (workspaceResult !== undefined) return workspaceResult;
    const gatewayResult = mappedGatewayError(error, workerCtx.deps, workerCtx.correlationId);
    if (gatewayResult !== undefined) return gatewayResult;
    throw error;
  }
}

async function prepareGroundedAsk(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal: AbortSignal,
): Promise<PreparedGroundedAsk | RouteResult> {
  let raw: string;
  try {
    raw = await readBoundedRequestBody(ctx.req, MAX_BODY_BYTES, signal, ctx.correlationId);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return payloadTooLarge();
    if (error instanceof RequestBodyCancelledError) return groundedCancelledResult();
    throw error;
  }
  if (signal.aborted) return groundedCancelledResult();
  const parsed = parseBody(raw);
  if (parsed.kind === "err") return parsed.result;
  const chat = findChatById(deps, parsed.value.chatId);
  if (chat === undefined) return notFound("Chat not found.");
  return { chat, input: parsed.value, signal, request: ctx.req, correlationId: ctx.correlationId };
}

function resolveGroundedRunner(
  deps: UiHandlerDeps,
  prepared: PreparedGroundedAsk,
  runner: GroundedRunner | undefined,
):
  | {
      readonly modelId: string;
      readonly contextProfile: UiHandlerDeps["contextProfile"];
      readonly runner: GroundedRunner;
    }
  | RouteResult {
  const modelId = groundedModelId(prepared);
  const readinessAdmission = groundedReadinessAdmission(prepared);
  const { signal, correlationId } = prepared;
  const userMessageId = admittedGroundedUser(prepared).id;
  if (runner !== undefined) {
    return {
      modelId,
      contextProfile: currentContextProfileForModel(deps, modelId),
      runner,
    };
  }
  const contextProfile = currentContextProfileForModel(deps, modelId);
  const builtRunner = defaultRunner(
    deps,
    modelId,
    readinessAdmission,
    signal,
    contextProfile,
    correlationId,
    userMessageId,
  );
  if (typeof builtRunner !== "function") return builtRunner;
  return { modelId, contextProfile, runner: builtRunner };
}

// ─── Multi-source seam (test injection) ───────────────────────────────────────

// Epic #532 — the multi-source branch's two ports. Tests inject a deterministic retriever (no real
// workspace) plus an answerer; production omits this and builds both from the resolved model port.
export interface MultiSourceSeam {
  readonly retriever: GroundedRetriever;
  readonly answerer: MultiSourceAnswerer;
  /** Test-only: hand the entailment stage in instead of building one from `deps` (KEIKO-0237). */
  readonly entailmentStageFactory?: EntailmentStageFactory;
}

function resolveMultiSourceSeam(
  deps: UiHandlerDeps,
  modelId: string,
  readinessAdmission: ConversationReadinessAdmission,
  signal: AbortSignal,
  override: MultiSourceSeam | undefined,
  correlationId: string | undefined,
  answerOptions: Pick<GroundedAnswerOptions, "currentQuestion" | "answerOnlyContextAvailable"> & {
    readonly userMessageId?: string;
  },
): MultiSourceSeam | RouteResult {
  if (override !== undefined) return override;
  const resolvedModel = deps.modelPortFactory(modelId);
  if (resolvedModel === undefined) {
    return { status: 400, body: errorBody("NO_MODEL", "No model provider is configured.") };
  }
  const model = withConversationReadinessAdmission(
    withChatOutageWindow(withChatContentPolicy(deps, resolvedModel)),
    modelId,
    readinessAdmission,
    deps,
  );
  return {
    retriever: defaultRetriever(signal, deps, correlationId),
    answerer: createMultiSourceAnswerer(deps, model, modelId, signal, correlationId, answerOptions),
  };
}

async function dispatchMultiSourceAsk(
  args: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  scopes: ReturnType<typeof buildConnectedScopes>,
  skippedFolders: readonly SkippedFolderScope[],
  seamOverride: MultiSourceSeam | undefined,
): Promise<RouteResult> {
  const { chat, input, signal } = args;
  // An injected seam (tests) bypasses model-capability resolution exactly as the single-source path
  // does for an injected runner: there is no real model port to validate against. Production (no
  // override) resolves the chat-model guardrails once, shared with the single path.
  const modelId = groundedModelId(args);
  const seam = resolveMultiSourceSeam(
    deps,
    modelId,
    groundedReadinessAdmission(args),
    signal,
    seamOverride,
    args.correlationId,
    {
      currentQuestion: input.content,
      answerOnlyContextAvailable: canAnswerWithoutDataEvidence(args, deps),
      userMessageId: admittedGroundedUser(args).id,
    },
  );
  if ("status" in seam) return seam;
  return runMultiSourceAsk({
    ...groundedRetrievalContinuityFields(input),
    chat,
    scopes,
    ...(args.sourceScopeFingerprints === undefined
      ? {}
      : { sourceScopeFingerprints: args.sourceScopeFingerprints }),
    content: input.content,
    retrievalContent: input.retrievalContent,
    answerContent: input.answerContent ?? input.content,
    answerOnlyContextAvailable: canAnswerWithoutDataEvidence(args, deps),
    ...(input.clientTurnId === undefined ? {} : { clientTurnId: input.clientTurnId }),
    commitTurnId: groundedCommitTurnId(args),
    userMessage: admittedGroundedUser(args),
    modelId,
    contextProfile: currentContextProfileForModel(deps, modelId),
    deps,
    retriever: seam.retriever,
    answerer: seam.answerer,
    signal,
    ...(seam.entailmentStageFactory !== undefined
      ? { entailmentStageFactory: seam.entailmentStageFactory }
      : {}),
    preSkipped: skippedFolders.map((s) => ({ label: s.label, message: s.message })),
    correlationId: args.correlationId,
  });
}

// Epic #532 — builds the single-source SelectedScope from the canonical list when the legacy
// `connectedScope` field is absent. Uses index 0's per-source id; this branch never applies to a
// legacy chat (which carries `connectedScope`), so the byte-identical legacy path is untouched.
function singleScopeFromList(
  chat: Chat,
  scopes: ReturnType<typeof buildConnectedScopes>,
): SelectedScope | undefined {
  const cs = scopes[0];
  if (cs === undefined) return undefined;
  return buildSelectedScopeFrom(chat, cs, deriveScopeIdFrom(chat, cs, 0));
}

function firstScopeWorkspaceFs(
  scopes: ReturnType<typeof buildConnectedScopes>,
): WorkspaceFs | undefined {
  const first = scopes[0];
  return first === undefined ? undefined : groundedScopeWorkspaceFs(first);
}

/** The selected scope of the single-source folder path, from a Chat whose folders are canonical. */
function singleFolderSelectedScope(
  chat: Chat,
  scopes: ReturnType<typeof buildConnectedScopes>,
): SelectedScope | undefined {
  return buildSelectedScope(chat) ?? singleScopeFromList(chat, scopes);
}

/** The Chat's one folder as the request's retrieval canonicalised it, with its selection digest. */
function admittedSoleFolder(
  chat: Chat,
  deps: UiHandlerDeps,
  request: IncomingMessage | undefined,
  correlationId: string | undefined,
):
  | {
      readonly canonical: ReturnType<typeof canonicalizeGroundedFolderScopes>["canonical"];
      readonly selected: SelectedScope;
      readonly configurationDigest: string;
    }
  | undefined {
  const { canonical, skipped } = canonicalizeGroundedFolderScopes(
    chat,
    deps,
    buildConnectedScopes(chat),
    request,
    correlationId,
  );
  if (canonical.length !== 1 || skipped.length > 0) return undefined;
  const selected = singleFolderSelectedScope(withCanonicalFolderScopes(chat, canonical), canonical);
  const configurationDigest = connectedFolderConfigurationDigest(chat);
  if (selected === undefined || configurationDigest === undefined) return undefined;
  return { canonical, selected, configurationDigest };
}

/**
 * The connected-folder tool's source for a Chat with one folder: the root admission, the selected
 * scope and the search scope of the single retrieval this request also runs, so the tool can reach
 * nothing that retrieval could not. Undefined when the folder is not admitted exactly once; the
 * retrieval then reports that refusal itself.
 */
export function admitConnectedFolderToolSource(
  chat: Chat,
  deps: UiHandlerDeps,
  request: IncomingMessage | undefined,
  correlationId: string | undefined,
): ConnectedFolderToolSource | undefined {
  const admitted = admittedSoleFolder(chat, deps, request, correlationId);
  if (admitted === undefined) return undefined;
  const { canonical, selected, configurationDigest } = admitted;
  const fs = firstScopeWorkspaceFs(canonical) ?? nodeWorkspaceFs;
  const { contentRedaction, contentSecrets } = groundedExplorationPolicies(deps);
  try {
    const scope = connectedContextSearchScope(selected, fs, {
      contentRedaction,
      contentSecrets,
      correlationId,
    });
    // A whole folder without a single entry has nothing a look-up could find: the request keeps
    // the single retrieval, which abstains before any model call.
    if (scope.relativePaths.length === 0 && fs.readDir(scope.workspace.root, 1).length === 0) {
      return undefined;
    }
    return { scope, fs, configurationDigest };
  } catch (error) {
    // The root was admitted a moment ago and is gone or denied now. The denial is already recorded
    // by the root resolver, and the retrieval of this request reports the same state as its answer.
    if (error instanceof PathDeniedError || error instanceof WorkspaceNotFoundError) {
      return undefined;
    }
    throw error;
  }
}

// Epic #532 — the folder-only branch (0 handled by caller; 1 → single-source runner unless
// there are pre-skipped folders, in which case multi-source carries the skip notice; 2+ → the
// multi-source merge). Extracted so handleGroundedAsk stays the thin count-based dispatcher.
// Release 0.2.0 — ask-path defense-in-depth (mirror of the hybrid path's capSourcesToLimits):
// a stored over-cap chat (legacy rows, or an operator who later lowered the limits) must not
// fan out unboundedly at ask time. The first `cap` folders (connection order) stay live; the
// rest surface as source-skipped notices (basename label only — no path leak).
function capFolderScopesForAsk(
  deps: UiHandlerDeps,
  scopes: ReturnType<typeof buildConnectedScopes>,
  skippedFolders: readonly SkippedFolderScope[],
): { scopes: ReturnType<typeof buildConnectedScopes>; skipped: readonly SkippedFolderScope[] } {
  const cap = currentGroundingLimits(deps).maxConnectedSources;
  if (scopes.length <= cap) return { scopes, skipped: skippedFolders };
  const overCap = scopes.slice(cap).map((scope): SkippedFolderScope => {
    const label = scope.root !== undefined ? basename(scope.root) : "project";
    const message = "skipped: over the connected-source limit";
    return { label, message, reason: badRequest(`Source "${label}" ${message}.`) };
  });
  return { scopes: scopes.slice(0, cap), skipped: [...skippedFolders, ...overCap] };
}

async function dispatchFolderAsk(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  allScopes: ReturnType<typeof buildConnectedScopes>,
  allSkippedFolders: readonly SkippedFolderScope[],
  runner: GroundedRunner | undefined,
  multiSource: MultiSourceSeam | undefined,
): Promise<RouteResult> {
  const { chat, input, signal } = prepared;
  const { scopes, skipped: skippedFolders } = capFolderScopesForAsk(
    deps,
    allScopes,
    allSkippedFolders,
  );
  // 2+ healthy folders or 1 healthy + some skipped → multi-source (carries skip-notice).
  if (scopes.length >= 2 || (scopes.length === 1 && skippedFolders.length > 0)) {
    return dispatchMultiSourceAsk(prepared, deps, scopes, skippedFolders, multiSource);
  }
  const scope = singleFolderSelectedScope(chat, scopes);
  if (scope === undefined) {
    return badRequest("Chat has no connected scope.");
  }
  const resolved = resolveGroundedRunner(deps, prepared, runner);
  if ("status" in resolved) return resolved;
  return runAsk({
    ...groundedRetrievalContinuityFields(input),
    chat,
    scope,
    content: input.content,
    retrievalContent: input.retrievalContent,
    answerContent: input.answerContent ?? input.content,
    answerOnlyContextAvailable: canAnswerWithoutDataEvidence(prepared, deps),
    ...(input.clientTurnId === undefined ? {} : { clientTurnId: input.clientTurnId }),
    commitTurnId: groundedCommitTurnId(prepared),
    userMessage: admittedGroundedUser(prepared),
    modelId: resolved.modelId,
    contextProfile: resolved.contextProfile,
    deps,
    runner: resolved.runner,
    ...optionalWorkspaceFs(firstScopeWorkspaceFs(scopes)),
    signal,
    correlationId: prepared.correlationId,
  });
}

// ─── Hybrid seam (test injection) ─────────────────────────────────────────────

// Epic #189 — the hybrid branch's three ports. Tests inject deterministic retrieval/answer (no real
// workspace or embeddings); production omits this and builds them inside runHybridGroundedAsk.
export interface HybridSeam {
  readonly folderRetriever?: FolderRetriever;
  readonly connectorRetrieve?: ConnectorRetrieve;
  readonly answer?: HybridAnswerer;
  /** Test-only: hand the entailment stage in instead of building one from `deps` (KEIKO-0237). */
  readonly entailmentStageFactory?: EntailmentStageFactory;
}

function hybridSeamFields(seam: HybridSeam | undefined): Partial<{
  folderRetriever: FolderRetriever;
  connectorRetrieve: ConnectorRetrieve;
  answer: HybridAnswerer;
  entailmentStageFactory: EntailmentStageFactory;
}> {
  if (seam === undefined) return {};
  return {
    ...(seam.folderRetriever !== undefined ? { folderRetriever: seam.folderRetriever } : {}),
    ...(seam.connectorRetrieve !== undefined ? { connectorRetrieve: seam.connectorRetrieve } : {}),
    ...(seam.answer !== undefined ? { answer: seam.answer } : {}),
    ...(seam.entailmentStageFactory !== undefined
      ? { entailmentStageFactory: seam.entailmentStageFactory }
      : {}),
  };
}

async function dispatchHybridAsk(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  skippedFolders: readonly SkippedFolderScope[],
  seam: HybridSeam | undefined,
): Promise<RouteResult> {
  const { chat, input, signal } = prepared;
  // An injected answerer (tests) bypasses model-capability resolution exactly as the multi-source
  // path does: there is no real model port to validate. Production resolves the guardrails once.
  const modelId = groundedModelId(prepared);
  return runHybridGroundedAsk({
    ...groundedRetrievalContinuityFields(input),
    chat,
    ...(prepared.sourceScopeFingerprints === undefined
      ? {}
      : { sourceScopeFingerprints: prepared.sourceScopeFingerprints }),
    content: input.content,
    retrievalContent: input.retrievalContent,
    answerContent: input.answerContent ?? input.content,
    answerOnlyContextAvailable: canAnswerWithoutDataEvidence(prepared, deps),
    ...(input.clientTurnId === undefined ? {} : { clientTurnId: input.clientTurnId }),
    userMessage: admittedGroundedUser(prepared),
    modelId,
    contextProfile: currentContextProfileForModel(deps, modelId),
    deps,
    signal,
    correlationId: prepared.correlationId,
    readinessAdmission: groundedReadinessAdmission(prepared),
    onKnowledgeEmbeddingEpoch: prepared.onKnowledgeEmbeddingEpoch,
    preSkippedFolders: skippedFolders.map((s) => ({
      label: s.label,
      reason: "not-accessible",
      message: s.message,
    })),
    ...hybridSeamFields(seam),
  });
}

// ─── Public handler ───────────────────────────────────────────────────────────

function canonicalizePreparedFolderScopes(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): CanonicalizedFolderScopes {
  return canonicalizeGroundedFolderScopes(
    prepared.chat,
    deps,
    buildConnectedScopes(prepared.chat),
    prepared.request,
    prepared.correlationId,
  );
}

function unavailableFolderResult(skipped: readonly SkippedFolderScope[]): RouteResult {
  return (
    skipped.find((entry) => entry.reason.status === 503)?.reason ??
    skipped[0]?.reason ??
    badRequest("Chat has no connected scope.")
  );
}

async function dispatchPreparedGroundedAsk(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  runner?: GroundedRunner,
  multiSource?: MultiSourceSeam,
  hybrid?: HybridSeam,
): Promise<RouteResult> {
  const { chat } = prepared;
  // Epic #189 — count-based dispatch over BOTH source kinds. 0+0 → no scope. Connector-free chats
  // keep the EXISTING folder path (#532, byte-identical). A lone connector with no folders keeps the
  // EXISTING single-connector path (#189, byte-identical). Everything else (folders+connector, or
  // 2+ connectors) is the hybrid merge.
  // Fail-soft: inaccessible/denied folders are skipped; only effective (canonical) counts drive
  // dispatch. With no usable source, preserve the admission failure or retriable outage status.
  const {
    canonical: canonicalFolderScopes,
    skipped: skippedFolders,
    sourceScopeFingerprints,
  } = canonicalizePreparedFolderScopes(prepared, deps);
  const preparedWithCanonicalFolders: PreparedGroundedAsk = {
    ...prepared,
    chat: withCanonicalFolderScopes(chat, canonicalFolderScopes),
    sourceScopeFingerprints,
  };
  const connectorCount = buildLocalKnowledgeScopes(chat).length;
  const effectiveFolders = canonicalFolderScopes.length;
  if (effectiveFolders === 0 && connectorCount === 0) {
    return unavailableFolderResult(skippedFolders);
  }
  if (connectorCount === 0) {
    return dispatchFolderAsk(
      preparedWithCanonicalFolders,
      deps,
      canonicalFolderScopes,
      skippedFolders,
      runner,
      multiSource,
    );
  }
  if (effectiveFolders === 0 && connectorCount === 1) {
    return handleLocalKnowledgeGroundedAsk(
      chat,
      {
        ...prepared.input,
        answerOnlyContextAvailable: canAnswerWithoutDataEvidence(prepared, deps),
        userMessage: admittedGroundedUser(prepared),
      },
      deps,
      prepared.signal,
      groundedReadinessAdmission(prepared),
      prepared.correlationId,
      prepared.onKnowledgeEmbeddingEpoch,
    );
  }
  return dispatchHybridAsk(preparedWithCanonicalFolders, deps, skippedFolders, hybrid);
}

function groundedSkillSelectionRefusal(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): RouteResult | undefined {
  return markdownSkillSelectionRefusal(
    deps,
    prepared.chat.id,
    prepared.input.expectedSkillSelectionRevision,
    prepared.correlationId,
  );
}

function admitGroundedUser(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): PreparedGroundedAsk | RouteResult {
  if (prepared.userMessage !== undefined) return prepared;
  const skillRefusal = groundedSkillSelectionRefusal(prepared, deps);
  if (skillRefusal !== undefined) return skillRefusal;
  const messageCountBeforeTurn = deps.store.countMessages(prepared.chat.id);
  const newUserMessage = {
    chatId: prepared.chat.id,
    role: "user",
    content: redactString(currentContentRedactor(deps), prepared.input.content),
    timestamp: Date.now(),
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  } as const;
  const commitTurnId = prepared.input.clientTurnId ?? randomUUID();
  const admission = deps.store.admitChatTurn(commitTurnId, newUserMessage, {
    identityContent: frozenGroundedTurnIdentity(prepared),
    draftSubmission: prepared.input.draftSubmission,
    correlationId: prepared.correlationId,
  });
  if (admission.kind === "admitted") {
    prepared.onAdmitted?.(admission.userMessage);
    return {
      ...prepared,
      commitTurnId,
      userMessage: admission.userMessage,
      messageCountBeforeTurn,
    };
  }
  if (admission.kind === "replay") {
    return admission.assistantMessage.groundedAnswer === undefined
      ? groundedTurnConflict("CHAT_TURN_IDEMPOTENCY_CONFLICT")
      : { status: 200, body: admission.assistantMessage.groundedAnswer };
  }
  return groundedTurnConflict(
    admission.kind === "in-progress" ? "CHAT_TURN_IN_PROGRESS" : "CHAT_TURN_IDEMPOTENCY_CONFLICT",
  );
}

async function admitGroundedModel(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  allowInjectedModelSeam: boolean,
): Promise<PreparedGroundedAsk | RouteResult> {
  const requestedModelId = prepared.input.modelId ?? prepared.chat.selectedModel;
  const resolvedModelId = resolveGroundedModelId(deps, prepared.chat, prepared.input.modelId);
  if (typeof resolvedModelId !== "string") {
    if (!allowInjectedModelSeam) return resolvedModelId;
    // Deterministic injected answer ports do not perform provider egress. Preserve those test
    // seams without weakening production model validation.
    return {
      ...prepared,
      modelId: requestedModelId,
      readinessAdmission: { modelId: requestedModelId },
    };
  }
  const modelId = resolvedModelId;
  // Join configuration-owned initialization after restart or replacement. Grounded questions
  // never start provider probes; injected deterministic answer ports skip this await.
  if (!allowInjectedModelSeam) {
    await awaitInitializedConversationReadiness(deps, modelId, prepared.correlationId);
  }
  const readinessAdmission = captureConversationReadinessAdmission(deps, modelId);
  return "status" in readinessAdmission
    ? readinessAdmission
    : { ...prepared, modelId, readinessAdmission };
}

function groundedTurnConflict(
  code: "CHAT_TURN_IDEMPOTENCY_CONFLICT" | "CHAT_TURN_IN_PROGRESS",
): RouteResult {
  return {
    status: 409,
    body: errorBody(
      code,
      code === "CHAT_TURN_IN_PROGRESS"
        ? "The canonical chat turn is still in progress."
        : "The canonical chat turn identity conflicts with this request.",
    ),
  };
}

function compactGroundedCurrentPrompt(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): Promise<string> {
  const modelId = groundedModelId(prepared);
  const profile = currentContextProfileForModel(deps, modelId) ?? DEFAULT_CONTEXT_PROFILE;
  const messageId = admittedGroundedUser(prepared).id;
  const skill = deps.store.markdownSkills.forTurn(messageId);
  return compactCurrentChatPrompt({
    content: prepared.input.content,
    modelId,
    profile,
    protectedInstructionTokens: markdownSkillCompactionReserve(
      skill,
      profile,
      groundedSystemPrompt(currentOwnAssessmentPolicy(deps), "file", deploymentContentPolicy(deps)),
    ),
    signal: prepared.signal,
    correlationId: prepared.correlationId,
    redact: (value) => redactedString(currentContentRedactor(deps), value),
    call: (request, signal) => {
      const model = resolveGroundedAnswerModel(deps, modelId, groundedReadinessAdmission(prepared));
      if (isRouteResult(model))
        throw new ProviderError("The prompt compaction model is unavailable.", model.status);
      return withMarkdownSkillAdmission(
        model,
        deps.store.markdownSkills,
        messageId,
        deps.markdownSkillAuthority,
      ).call(request, signal);
    },
  });
}

async function withGroundedContinuity(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): Promise<PreparedGroundedAsk> {
  const continuityStartedAt = Date.now();
  const content = await compactGroundedCurrentPrompt(prepared, deps);
  const continuity = groundedConversationContinuity(
    deps,
    { ...admittedGroundedUser(prepared), content },
    groundedModelId(prepared),
    prepared.correlationId,
    admittedGroundedUser(prepared).content,
    recentGroundedHistoryReserve(
      currentContextProfileForModel(deps, groundedModelId(prepared)) ?? DEFAULT_CONTEXT_PROFILE,
    ),
  );
  return {
    ...prepared,
    continuity,
    continuityStartedAt,
    historyQuestion: (history: string): string => [history, content].filter(Boolean).join("\n\n"),
    input: {
      ...prepared.input,
      content,
      retrievalContent: continuity.retrievalContent,
      ...groundedRetrievalContinuityFields(continuity),
      answerContent: [continuity.answerContext, content].filter(Boolean).join("\n\n"),
    },
  };
}

// Audit a request-local summary without making it eligible for checkpoint recovery.
function requestHistoryEvidence(
  record: NonNullable<GroundedConversationContinuity["compaction"]>,
): NonNullable<GroundedConversationContinuity["compaction"]> {
  const { conversationCoverage: _coverage, ...evidence } = record;
  return evidence;
}

function persistGroundedContinuity(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  result: RouteResult,
): void {
  if (result.status !== 200 || prepared.continuity?.compaction === undefined) return;
  if (prepared.messageCountBeforeTurn === undefined || prepared.continuityStartedAt === undefined)
    throw new Error("Grounded continuity evidence was not admitted.");
  persistChatCompactionEvidence(deps, {
    compaction: requestHistoryEvidence(prepared.continuity.compaction),
    chatId: prepared.chat.id,
    modelId: groundedModelId(prepared),
    messageCount: prepared.messageCountBeforeTurn,
    startedAt: prepared.continuityStartedAt,
    finishedAt: Date.now(),
    correlationId: prepared.correlationId,
  });
}

// The grounded answer carries the standing profile ahead of the retrieved memories (#4228). Both
// stay untrusted data; the sent evidence alone decides what a source says. A refused "Merke dir"
// travels with them, so a grounded answer cannot claim it was stored either (#4213).
function groundedMemoryBlocks(memory: ConversationMemoryResultWire): {
  readonly profile: readonly string[];
  readonly recalled: readonly string[];
} {
  if (!memory.context.enabled) return { profile: [], recalled: [] };
  const memoryText = memory.context.text.trim();
  const profile = renderStandingProfileBlock(
    memory.context.profile?.entries.map((entry) => entry.text) ?? [],
  );
  return {
    profile: profile === undefined ? [] : [profile],
    recalled: memoryText.length === 0 ? [] : [renderConversationMemoryContextBlock(memoryText)],
  };
}

function groundedAnswerContent(
  content: string,
  memory: ConversationMemoryResultWire,
  rememberNotice: string | undefined,
): string {
  const { profile, recalled } = groundedMemoryBlocks(memory);
  const notice = rememberNotice === undefined ? [] : [rememberNotice];
  const blocks = [...profile, ...notice, ...recalled];
  if (blocks.length === 0) return content;
  // The person's question never opens Keiko's memory or profile fences (#4698 review).
  const question = escapeConversationMemoryFenceMarkers(content);
  return ["User question:", question, "", blocks.join("\n\n")].join("\n");
}

function groundedMemoryPreparationFailure(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  error: unknown,
): PreparedGroundedAsk | RouteResult {
  recordGroundedMemoryFailure(prepared, deps, error);
  return prepared;
}

function withPreparedGroundedMemory(
  prepared: PreparedGroundedAsk,
  context: ConversationMemoryRuntimeContext,
  result: ConversationMemoryResultWire,
  rememberNotice: string | undefined,
): PreparedGroundedAsk {
  return {
    ...prepared,
    input: {
      ...prepared.input,
      answerContent: groundedAnswerContent(
        prepared.input.answerContent ?? prepared.input.content,
        result,
        rememberNotice,
      ),
    },
    historyQuestion: (history): string =>
      groundedAnswerContent(
        prepared.historyQuestion?.(history) ?? prepared.input.content,
        result,
        rememberNotice,
      ),
    memory: {
      context,
      result,
      answerOnlyContextAvailable:
        result.context.enabled &&
        result.context.memories.length > 0 &&
        result.context.text.trim().length > 0,
    },
  };
}

// A clear "Merke dir" asked of a grounded answer while Chat memory is off stores nothing: the answer
// learns that before it is written, like a refused statement (#4213), and the turn records it. It
// reads the person's own words: after compaction the prompt is the model's summary (PR #4568 review).
function memoryOffRememberNotice(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): string | undefined {
  const content = groundedSpokenContent(prepared);
  const notice = memoryOffRememberNoticeFor(deps, { content, memory: prepared.input.memory });
  if (notice === undefined) return undefined;
  logExplicitMemoryRemember("memory-off", correlationIdOrUnknown(prepared.correlationId));
  return notice;
}

function withMemoryOffRememberNotice(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): PreparedGroundedAsk {
  const notice = memoryOffRememberNotice(prepared, deps);
  if (notice === undefined) return prepared;
  const question = prepared.input.answerContent ?? prepared.input.content;
  const answerContent = ["User question:", question, "", notice].join("\n");
  return {
    ...prepared,
    historyQuestion: (history): string =>
      [
        "User question:",
        prepared.historyQuestion?.(history) ?? prepared.input.content,
        "",
        notice,
      ].join("\n"),
    input: { ...prepared.input, answerContent },
  };
}

async function prepareGroundedMemory(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): Promise<PreparedGroundedAsk | RouteResult> {
  const memoryRequest = prepared.input.memory;
  if (memoryRequest === undefined) return withMemoryOffRememberNotice(prepared, deps);
  const context = prepared.memoryContext;
  if (context === undefined) {
    return groundedMemoryPreparationFailure(
      prepared,
      deps,
      Object.assign(new Error("Grounded memory context is unavailable"), {
        name: "GroundedMemoryContextUnavailable",
      }),
    );
  }
  try {
    const request = {
      chatId: prepared.chat.id,
      projectPath: prepared.chat.projectPath,
      content: groundedSpokenContent(prepared),
      modelId: prepared.input.modelId,
      documentContext: [],
      attachments: [],
      memory: memoryRequest,
      discussionMode: undefined,
    };
    const result = await buildMemoryResult(request, deps, context, prepared.signal);
    const notice =
      memoryOffRememberNotice(prepared, deps) ??
      (rememberRequestRefusedIn(deps, request, context)
        ? CONVERSATION_REMEMBER_REFUSED_NOTICE
        : undefined);
    return withPreparedGroundedMemory(prepared, context, result, notice);
  } catch (error) {
    if (prepared.signal.aborted) return groundedCancelledResult();
    return groundedMemoryPreparationFailure(prepared, deps, error);
  }
}

function groundedScopeRefusal(
  admitted: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  reason: "scope-identity-mismatch" | "grounding-mode-changed" | "scope-changed-during-answer",
): RouteResult {
  const message = {
    "scope-identity-mismatch": "The grounded source scope changed before the turn could run.",
    "grounding-mode-changed": "The chat grounding mode changed before the turn could run.",
    "scope-changed-during-answer":
      "The grounded source scope changed while the answer was in progress.",
  }[reason];
  logChatRejection(
    "chat.send.rejected",
    admitted.correlationId,
    groundedModelId(admitted),
    deps,
    409,
    "grounding-scope",
  );
  emitServerDiagnostic(deps.diagnostics, {
    ...serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(admitted.correlationId),
      operation: "POST /api/chats/messages/grounded",
      source: `grounded.qa.${reason}`,
      error: Object.assign(new Error(message), { code: "GROUNDING_SCOPE_CHANGED" }),
      redact: (value): string => redactString(deps.redactor, value),
    }),
    errorClass: "invalid-request",
    httpStatus: 409,
    diagnosticOutcome: "request-refused",
  });
  return settleGroundedChatTurn(admitted, deps, {
    status: 409,
    body: errorBody("GROUNDING_SCOPE_CHANGED", message, admitted.correlationId),
  });
}

function admittedGroundingScopeFailure(
  admitted: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): RouteResult | undefined {
  const expectedIdentity = admitted.input.expectedGroundingScopeIdentity;
  if (
    expectedIdentity !== undefined &&
    expectedIdentity !== deriveChatGroundingScopeIdentity(admitted.chat)
  ) {
    return groundedScopeRefusal(admitted, deps, "scope-identity-mismatch");
  }
  if (
    expectedIdentity === undefined ||
    buildConnectedScopes(admitted.chat).length > 0 ||
    buildLocalKnowledgeScopes(admitted.chat).length > 0
  ) {
    return undefined;
  }
  return groundedScopeRefusal(admitted, deps, "grounding-mode-changed");
}

function withHistoryCompactionSummary(
  pack: GroundedAnswerContextPackSummary,
): GroundedAnswerContextPackSummary {
  return pack.contextSummary === undefined
    ? pack
    : {
        ...pack,
        contextSummary: { ...pack.contextSummary, compactionActive: true },
      };
}

function withGroundedCompactionSummary(
  prepared: PreparedGroundedAsk,
  result: RouteResult,
): RouteResult {
  if (
    prepared.continuity?.compaction === undefined ||
    result.status !== 200 ||
    !groundedAnswerBody(result.body)
  )
    return result;
  const answer = result.body;
  if (answer.groundingKind === "local-knowledge") return result;
  const contextPack =
    answer.groundingKind === "hybrid"
      ? { ...answer.contextPack, folder: withHistoryCompactionSummary(answer.contextPack.folder) }
      : withHistoryCompactionSummary(answer.contextPack);
  return { ...result, body: { ...answer, contextPack } };
}

async function prepareGroundedMemoryWithContinuity(
  admitted: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): Promise<PreparedGroundedAsk | RouteResult> {
  const prepared = await prepareGroundedMemory(await withGroundedContinuity(admitted, deps), deps);
  if (
    isRouteResult(prepared) ||
    prepared.continuity === undefined ||
    prepared.historyQuestion === undefined ||
    prepared.messageCountBeforeTurn === 0
  )
    return prepared;
  const user = admittedGroundedUser(prepared);
  return {
    ...prepared,
    historyPlan: {
      correlationId: prepared.correlationId,
      overhead: (accounting) => groundedTurnOverhead(deps.chatToolTurn, accounting),
      initial: prepared.continuity,
      selected: prepared.continuity,
      question: prepared.historyQuestion,
      assemble: (budget) =>
        groundedConversationContinuity(
          deps,
          { ...user, content: prepared.input.content },
          groundedModelId(prepared),
          prepared.correlationId,
          user.content,
          budget,
        ),
    },
  };
}

async function dispatchGroundedAnswerWithEpoch(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  runner: GroundedRunner | undefined,
  multiSource: MultiSourceSeam | undefined,
  hybrid: HybridSeam | undefined,
): Promise<{
  readonly result: RouteResult;
  readonly stagedAssistantId?: string;
  readonly epoch?: KnowledgeEmbeddingEpoch | undefined;
}> {
  let epoch: KnowledgeEmbeddingEpoch | undefined;
  const guarded = withMemoryPromptAdmission(deps, prepared.memory?.result);
  const result = await dispatchPreparedGroundedAsk(
    {
      ...prepared,
      onKnowledgeEmbeddingEpoch: (bound): void => {
        epoch = bound;
      },
    },
    {
      ...guarded,
      groundedHistory: prepared.historyPlan,
      groundedMemoryContextAvailable: hasAnswerOnlyContext(prepared),
    },
    runner,
    multiSource,
    hybrid,
  );
  return result.status === 200 && groundedAnswerBody(result.body)
    ? { result, stagedAssistantId: result.body.assistantMessageId, epoch }
    : { result };
}

async function enrichAndSettleGroundedAnswer(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  result: RouteResult,
  epoch: KnowledgeEmbeddingEpoch | undefined,
): Promise<RouteResult> {
  ensureNotCancelled(prepared.signal);
  const session =
    epoch === undefined ? undefined : openKnowledgeStoreForDeps(deps, { recover: false });
  const assertEvidenceCurrent = (): void => {
    if (session !== undefined && epoch !== undefined) {
      assertKnowledgeEmbeddingEpoch(deps, session.store, epoch);
    }
  };
  try {
    assertEvidenceCurrent();
    const withMemory = withGroundedCompactionSummary(
      prepared,
      await attachGroundedMemory(prepared, deps, result),
    );
    ensureNotCancelled(prepared.signal);
    return settleGroundedChatTurn(prepared, deps, withMemory, assertEvidenceCurrent);
  } finally {
    session?.close();
  }
}

function refuseGroundedEmbeddingEpoch(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  error: KnowledgeEmbeddingEpochChanged,
): RouteResult {
  logChatRejection(
    "chat.send.rejected",
    prepared.correlationId,
    groundedModelId(prepared),
    deps,
    409,
    "grounding-scope",
  );
  return knowledgeEmbeddingEpochChangedResult(error, deps, prepared.correlationId);
}

async function runAdmittedGroundedAsk(
  admitted: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  runner?: GroundedRunner,
  multiSource?: MultiSourceSeam,
  hybrid?: HybridSeam,
): Promise<RouteResult> {
  let stagedAssistantId: string | undefined;
  try {
    const memoryPrepared = await prepareGroundedMemoryWithContinuity(admitted, deps);
    ensureNotCancelled(admitted.signal);
    if (isRouteResult(memoryPrepared)) {
      return settleGroundedChatTurn(admitted, deps, memoryPrepared);
    }
    const staleReadiness = validateConversationReadinessAdmission(
      deps,
      groundedReadinessAdmission(memoryPrepared),
      groundedModelId(memoryPrepared),
    );
    if (staleReadiness !== undefined) {
      return settleGroundedChatTurn(memoryPrepared, deps, staleReadiness);
    }
    const staged = await dispatchGroundedAnswerWithEpoch(
      memoryPrepared,
      deps,
      runner,
      multiSource,
      hybrid,
    );
    stagedAssistantId = staged.stagedAssistantId;
    const fitted = {
      ...memoryPrepared,
      continuity: memoryPrepared.historyPlan?.selected ?? memoryPrepared.continuity,
    };
    const settled = await enrichAndSettleGroundedAnswer(fitted, deps, staged.result, staged.epoch);
    persistGroundedContinuity(fitted, deps, settled);
    return settled;
  } catch (error) {
    if (stagedAssistantId !== undefined) discardGroundedTurn(stagedAssistantId);
    failGroundedChatTurn(admitted, deps, error instanceof CancelledError);
    if (admitted.signal.aborted) return groundedCancelledResult();
    if (error instanceof KnowledgeEmbeddingEpochChanged) {
      return refuseGroundedEmbeddingEpoch(admitted, deps, error);
    }
    throw error;
  }
}

async function admitGroundedJiraTurn(
  admitted: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): Promise<Awaited<ReturnType<typeof prepareScopedChatToolTurn>> | RouteResult> {
  try {
    return await prepareScopedChatToolTurn(
      deps,
      groundedModelId(admitted),
      admittedGroundedUser(admitted),
      admitted.signal,
      admitted.correlationId,
      {
        uiLanguage: admitted.input.uiLanguage,
        githubReviewPublication: admitted.input.githubReviewPublication,
        // Only a Chat that asks Pods alone can be answered without tools; with a folder beside
        // them the model needs its tools, and a model without them is refused before any read.
        searchesKnowledge: buildConnectedScopes(admitted.chat).length === 0,
        connectedFolder: () =>
          admitConnectedFolderToolSource(
            admitted.chat,
            deps,
            admitted.request,
            admitted.correlationId,
          ),
      },
    );
  } catch (error) {
    failGroundedChatTurn(admitted, deps, error instanceof CancelledError);
    const mapped = mappedGatewayError(error, deps, admitted.correlationId);
    if (mapped !== undefined) return mapped;
    throw error;
  }
}

async function executeGroundedAskInTurn(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  runner?: GroundedRunner,
  multiSource?: MultiSourceSeam,
  hybrid?: HybridSeam,
): Promise<RouteResult> {
  const skillRefusal = groundedSkillSelectionRefusal(prepared, deps);
  if (skillRefusal !== undefined) return skillRefusal;
  const modelAdmitted = await admitGroundedModel(
    prepared,
    deps,
    runner !== undefined || multiSource !== undefined || hybrid?.answer !== undefined,
  );
  if (isRouteResult(modelAdmitted)) return modelAdmitted;
  const admitted = admitGroundedUser(modelAdmitted, deps);
  if (isRouteResult(admitted)) return admitted;
  const scopeFailure = admittedGroundingScopeFailure(admitted, deps);
  if (scopeFailure !== undefined) return scopeFailure;
  const releaseSession = beginAppSessionOperation(deps, admitted.request, admitted.signal, {
    correlationId: admitted.correlationId,
    surface: "grounded-chat",
  });
  try {
    const scope = await admitGroundedJiraTurn(admitted, deps);
    if (isRouteResult(scope)) return scope;
    const { toolTurn, deps: scoped } = scope;
    return await runAdmittedGroundedAsk(
      toolTurn === undefined
        ? admitted
        : {
            ...admitted,
            signal: chatToolTurnCancellationSignal(
              admitted.signal,
              toolTurn,
              admitted.correlationId,
            ),
          },
      scoped,
      runner,
      multiSource,
      hybrid,
    );
  } finally {
    releaseSession();
  }
}

async function executeGroundedAsk(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  runner?: GroundedRunner,
  multiSource?: MultiSourceSeam,
  hybrid?: HybridSeam,
): Promise<RouteResult> {
  const generation = new AbortController();
  prepared = { ...prepared, signal: AbortSignal.any([prepared.signal, generation.signal]) };
  const result = await runSerializedChatTurn(
    deps,
    prepared.chat.id,
    prepared.signal,
    () => {
      const chat = findChatById(deps, prepared.chat.id);
      if (chat === undefined) return notFound("Chat not found.");
      const frozen = freezeGroundedTurn({ ...prepared, chat }, deps);
      if (isRouteResult(frozen)) return frozen;
      if (frozen.input.clientTurnId !== undefined) {
        const inspection = deps.store.inspectChatTurn(
          chat.id,
          frozen.input.clientTurnId,
          frozenGroundedTurnIdentity(frozen),
        );
        if (inspection.kind === "replay") {
          return inspection.assistantMessage.groundedAnswer === undefined
            ? groundedTurnConflict("CHAT_TURN_IDEMPOTENCY_CONFLICT")
            : { status: 200, body: inspection.assistantMessage.groundedAnswer };
        }
      }
      const closed = chatClosedResult(chat);
      if (closed !== undefined) return closed;
      if (
        frozen.input.expectedGroundingScopeIdentity === undefined &&
        buildConnectedScopes(chat).length === 0 &&
        buildLocalKnowledgeScopes(chat).length === 0
      ) {
        return badRequest("Chat has no connected scope.");
      }
      return executeGroundedAskInTurn(frozen, deps, runner, multiSource, hybrid);
    },
    generation,
    prepared.correlationId,
  );
  return groundedTurnResult(result, prepared, deps);
}

function groundedTurnResult(
  result: RouteResult | typeof CHAT_TURN_WAIT_CANCELLED,
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
): RouteResult {
  if (result !== CHAT_TURN_WAIT_CANCELLED) return result;
  return (
    chatAuthenticationInterruption(
      prepared.signal,
      deps,
      prepared.correlationId,
      "POST /api/chats/messages/grounded",
    ) ?? groundedCancelledResult()
  );
}

function groundedCancelledResult(): RouteResult {
  return { status: 499, body: errorBody("CANCELLED", "Grounded request was cancelled.") };
}

function failGroundedChatTurn(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  cancelled: boolean,
): void {
  deps.store.failChatTurn(
    prepared.chat.id,
    groundedCommitTurnId(prepared),
    prepared.signal.aborted || cancelled ? "cancelled" : "failed",
  );
}

function attachEnrichedGroundedAnswer(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  answer: GroundedAnswer,
): void {
  if (
    answer.memory !== undefined ||
    hasAnswerOnlyContext(prepared) ||
    prepared.continuity?.compaction !== undefined
  ) {
    deps.store.attachGroundedAnswer(answer.assistantMessageId, answer);
  }
}

function settleGroundedChatTurn(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  result: RouteResult,
  assertEvidenceCurrent?: () => void,
): RouteResult {
  const commitTurnId = groundedCommitTurnId(prepared);
  if (result.status !== 200 || !groundedAnswerBody(result.body)) {
    failGroundedChatTurn(prepared, deps, result.status === 499);
    return result;
  }
  if (!groundedScopeStillCurrent(prepared, deps)) {
    discardGroundedTurn(result.body.assistantMessageId);
    return groundedScopeRefusal(prepared, deps, "scope-changed-during-answer");
  }
  attachEnrichedGroundedAnswer(prepared, deps, result.body);
  let completion;
  try {
    assertEvidenceCurrent?.();
    completion = deps.store.completeChatTurn(
      prepared.chat.id,
      commitTurnId,
      frozenGroundedTurnIdentity(prepared),
      result.body.assistantMessageId,
    );
  } catch (error) {
    discardGroundedTurn(result.body.assistantMessageId);
    throw error;
  }
  if (completion.kind !== "completed") {
    discardGroundedTurn(result.body.assistantMessageId);
    deps.store.failChatTurn(prepared.chat.id, commitTurnId);
    return groundedCompletionFailure(deps, prepared.correlationId, completion.kind);
  }
  commitGroundedTurn(result.body.assistantMessageId);
  runGroundedPostCommitMemorySideEffects(prepared, deps, result.body);
  return result;
}

function runGroundedPostCommitMemorySideEffects(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  answer: GroundedAnswer,
): void {
  // The admitted request owns the consent mark even when optional enrichment could not run.
  if (prepared.memoryContext === undefined) return;
  runPostCommitCanonicalTurnMemorySideEffects(
    deps,
    groundedCanonicalMemoryRequest(prepared, answer),
    prepared.memoryContext,
    answer.memory,
    answer.content,
    answer.assistantMessageId,
  );
}

export async function runGroundedAskInput(
  input: AskInput,
  deps: UiHandlerDeps,
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly correlationId?: string | undefined;
    readonly request?: IncomingMessage | undefined;
    readonly onAdmitted?: ((message: ChatMessage) => void) | undefined;
    readonly runner?: GroundedRunner | undefined;
    readonly multiSource?: MultiSourceSeam | undefined;
    readonly hybrid?: HybridSeam | undefined;
  } = {},
): Promise<RouteResult> {
  const chat = findChatById(deps, input.chatId);
  if (chat === undefined) return notFound("Chat not found.");
  return executeGroundedAsk(
    {
      chat,
      input,
      signal: options.signal ?? new AbortController().signal,
      correlationId: options.correlationId,
      request: options.request,
      onAdmitted: options.onAdmitted,
    },
    deps,
    options.runner,
    options.multiSource,
    options.hybrid,
  );
}

/** Adapt the ordinary buffered API to the same accepted grounded turn and canonical rows. */
export async function runMixedGroundedChat(
  parsed: ParsedDesktopChatSend,
  deps: UiHandlerDeps,
  signal: AbortSignal,
  correlationId: string | undefined,
  admission?: {
    readonly request: IncomingMessage;
    readonly onAdmitted: (message: ChatMessage) => void;
  },
): Promise<RouteResult> {
  const { request, chat } = parsed;
  if (request.attachments.length > 0 || request.documentContext.length > 0)
    return badRequest("Mixed grounded turns do not support supplemental attachments.");
  const result = await runGroundedAskInput(
    {
      chatId: chat.id,
      content: request.content,
      modelId: request.modelId,
      uiLanguage: request.uiLanguage,
      githubReviewPublication: request.githubReviewPublication,
      clientTurnId: request.clientTurnId,
      memory: request.memory,
      expectedGroundingScopeIdentity: request.expectedGroundingScopeIdentity,
      expectedSkillSelectionRevision: request.expectedSkillSelectionRevision,
    },
    deps,
    { signal, correlationId, request: admission?.request, onAdmitted: admission?.onAdmitted },
  );
  if (result.status !== 200 || !groundedAnswerBody(result.body)) return result;
  const user = deps.store.findMessageById(result.body.userMessageId);
  const assistant = deps.store.findMessageById(result.body.assistantMessageId);
  if (user === undefined || assistant === undefined)
    throw new Error("Grounded canonical rows unavailable");
  return {
    status: 200,
    body: {
      chat: deps.store.findChatById(chat.id) ?? chat,
      messages: browserChatMessages([user, assistant], correlationId),
      memory: result.body.memory,
    },
  };
}

function groundedAnswerBody(value: unknown): value is GroundedAnswer {
  return (
    typeof value === "object" &&
    value !== null &&
    "groundingKind" in value &&
    "userMessageId" in value &&
    "assistantMessageId" in value &&
    "content" in value
  );
}

function recordGroundedMemoryFailure(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  error: unknown,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(prepared.correlationId),
      operation: "grounded.memory",
      source: "grounded-qa.attach-memory",
      summary: "grounded-memory-enrichment-failed",
      error,
      redact: (value): string => redactString(deps.redactor, value),
    }),
  );
}

function groundedCanonicalMemoryRequest(
  prepared: PreparedGroundedAsk,
  answer: GroundedAnswer,
): CanonicalTurnMemoryRequest {
  return {
    chatId: prepared.chat.id,
    projectPath: prepared.chat.projectPath,
    messages: [
      { role: "user", content: groundedSpokenContent(prepared) },
      { role: "assistant", content: answer.content },
    ],
    modelId: prepared.input.modelId,
    memory: prepared.input.memory,
    groundingKind: answer.groundingKind,
    ...(prepared.userMessage === undefined ? {} : { sourceMessageId: prepared.userMessage.id }),
    ...(prepared.input.clientTurnId === undefined
      ? {}
      : { clientTurnId: prepared.input.clientTurnId }),
  };
}

async function attachGroundedMemory(
  prepared: PreparedGroundedAsk,
  deps: UiHandlerDeps,
  result: RouteResult,
): Promise<RouteResult> {
  const memoryRequest = prepared.input.memory;
  if (memoryRequest === undefined || result.status !== 200 || !groundedAnswerBody(result.body)) {
    return result;
  }
  const memoryPreparation = prepared.memory;
  if (memoryPreparation === undefined) return result;
  const body = hasAnswerOnlyContext(prepared)
    ? groundedAnswerWithMemoryUncertainty(result.body, deps)
    : result.body;
  const markedResult: RouteResult = body === result.body ? result : { ...result, body };
  const chat = deps.store.findChatById(prepared.chat.id) ?? prepared.chat;
  try {
    const memory = await buildCanonicalTurnMemoryResult(
      deps,
      groundedCanonicalMemoryRequest(
        { ...prepared, chat, input: { ...prepared.input, memory: memoryRequest } },
        result.body,
      ),
      memoryPreparation.context,
      {
        retrievalContent: groundedSpokenContent(prepared),
        precomputedMemory: memoryPreparation.result,
        correlationId: prepared.correlationId,
      },
    );
    return memory === undefined ? markedResult : { ...markedResult, body: { ...body, memory } };
  } catch (error) {
    recordGroundedMemoryFailure(prepared, deps, error);
    return markedResult;
  }
}

function groundedAnswerWithMemoryUncertainty(
  body: GroundedAnswer,
  deps: UiHandlerDeps,
): GroundedAnswer {
  const marker = uncitedMemoryContextMarker(Date.now());
  return {
    ...body,
    uncertainty: [
      ...body.uncertainty,
      { kind: marker.kind, claim: redactString(currentContentRedactor(deps), marker.claim) },
    ],
  };
}

function finalGroundedMemoryActivity(
  prepared: PreparedGroundedAsk,
  body: GroundedAnswer,
): ChatResponseMemoryActivity {
  const markerCount = body.uncertainty.filter(
    (marker) => marker.kind === "uncited-memory-context",
  ).length;
  const requestedDisposition = markerCount > 0 ? "included" : "excluded";
  return {
    ...memorySelectionLogFields(body.memory),
    uncitedMemoryContextMarkerCount: markerCount,
    memoryContextDisposition:
      prepared.input.memory?.enabled !== true ? "not-requested" : requestedDisposition,
  };
}

export async function handleGroundedAsk(
  ctx: RouteContext,
  requestDeps: UiHandlerDeps,
  runner?: GroundedRunner,
  multiSource?: MultiSourceSeam,
  hybrid?: HybridSeam,
): Promise<RouteResult> {
  // Every grounded answer resolves its model through `modelPortFactory`, so the window's status
  // key reaches the synthesis and repair calls of every grounded path (Codex review #4).
  const deps = withSourceDeliveryRequest(
    withChatTurnBrowserSession(bufferedChatRequestDeps(ctx, requestDeps), ctx.req),
    ctx,
  );
  const cancellation = createChatApprovalRequest(ctx, deps, "grounded request cancelled");
  try {
    const prepared = await prepareGroundedAsk(ctx, deps, cancellation.signal);
    if (cancellation.signal.aborted) return groundedCancelledResult();
    if ("status" in prepared) return prepared;
    const result = await executeGroundedAsk(
      { ...prepared, onAdmitted: cancellation.admit },
      deps,
      runner,
      multiSource,
      hybrid,
    );
    if (result.status === 200 && groundedAnswerBody(result.body)) {
      logChatResponseMessage(
        result.body.assistantMessageId,
        ctx.correlationId,
        finalGroundedMemoryActivity(prepared, result.body),
      );
    }
    return result;
  } finally {
    releaseSourceDeliveryReporter(ctx.correlationId);
    cancellation.dispose();
  }
}
