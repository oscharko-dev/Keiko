import { gitHubPodReadRule, withGitHubPodNotice } from "./github/chatSourceNotice.js";
import { contextWithMessageSurface, requestMemorySurface } from "./memory-source-surface.js";
import { withCutNotes } from "./chat-cut-answers.js";
import { githubChatReviewRequest } from "./github/reviewIntent.js";
import { chatAuthenticationInterruption } from "./chat-authentication-interruption.js";
import { browserChatMessages } from "./chat-message-projection.js";
import {
  EMPTY_STANDING_PROFILE,
  standingProfileForUser,
  standingProfileWire,
} from "./memory-profile.js";
import { MAX_DOCUMENT_CONTEXT_ENTRIES, parseDocumentContext } from "./chat-document-context.js";
import { prepareScopedChatToolTurn, type ChatToolTurnPort } from "./chat-tool-runtime.js";
import { CatalogDispatchFault } from "./tool-catalog/catalogToolErrors.js";
import {
  deploymentContentPolicy,
  currentContentRedactor,
  withChatContentPolicy,
} from "./content-redactor.js";
import { withChatOutageWindow, type ChatModelWaitPolicy } from "./chat-model-wait.js";
import { bufferedChatRequestDeps, bufferedChatWaitPolicy } from "./chat-buffered-model-status.js";
import { raceAbort } from "./abort-race.js";
import {
  invalidConversationModelResult,
  mappedConversationReadinessError,
  conversationModelNotReadyResult,
} from "./conversation-readiness-admission.js";
import { logChatCreationIntent } from "./store/chatCreationIntents.js";
import { resolveRegisteredWorkspaceProjectPath } from "./workspace-root-identity.js";
import {
  gitDescriptionSkillRefusal,
  parseExpectedSkillSelectionRevision,
  markdownSkillSelectionRefusal,
} from "./markdown-skill-selection-admission.js";
import { markdownSkillCompactionReserve } from "./markdown-skill-prompt.js";
import {
  CONVERSATION_REMEMBER_REFUSED_NOTICE,
  conversationSystemPrompt,
  renderStandingProfileBlock,
} from "./conversation-prompt.js";
import { withMarkdownSkillAdmission } from "./markdown-skill-admission.js";
import { CancelledError, TimeoutError } from "@oscharko-dev/keiko-security/errors/gateway";
import { hasGroundingScope, hasMixedJiraGroundingScope } from "./chat-grounding.js";
import { runMixedGroundedChat } from "./grounded-qa.js";
import {
  withAdoptedContextWindowRetry,
  type ContextWindowAttempt,
} from "./gateway-context-window.js";
import { compactCurrentChatPrompt } from "./chat-prompt-compaction.js";
// Desktop chat BFF routes for the Keiko canvas UI. These routes intentionally keep the model call
// behind the existing ModelPort/Gateway boundary: the browser sends only chat content and a registry
// model id, while provider endpoints and keys remain resolved from the local gateway config/.env.

import type { IncomingMessage } from "node:http";
import {
  captureChatHistoryWithCheckpoint,
  stampHistoryRevision,
  type GatewayHistorySnapshot,
} from "./chat-history-snapshot.js";
import { rehydrateChatHistory } from "./chat-history-rehydration.js";
import { priorTurnExchanges } from "./chat-tool-history.js";
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  GatewayError,
  ContextOverflowError,
  listCapabilities,
  listConfiguredCapabilities,
  type ModelCapability,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import type {
  ConversationDocumentContextWire,
  ConversationDocumentDeliveryWire,
  CodingWorkbenchMode,
  DiscussionMode,
  ChatMessageContentPart,
} from "@oscharko-dev/keiko-contracts";
import { isDiscussionMode } from "@oscharko-dev/keiko-contracts/runtime/discussion-intelligence";
import {
  isCodingWorkbenchMode,
  resolveEffectiveCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { DEFAULT_CONTEXT_PROFILE } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS,
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  isDesktopChatCreationRequestId,
  isConversationMemoryCaptureSurfaceWire,
  type ConversationMemoryCaptureSurfaceWire,
  type ConversationMemoryActionWire,
  type ConversationMemoryRequestWire,
  type ConversationMemoryResultWire,
  type DesktopChatSendRequestWire,
  type DesktopChatSendResponse,
  CONVERSATION_IMAGE_DELIVERY_INTENT,
  classifyAttachmentMime,
  normalizeAttachmentMime,
  chatCutAnswerFingerprint,
  type ChatCutAnswerReason,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  MemoryAuditEvent,
  MemoryId,
  MemoryProposalId,
  MemoryScope,
} from "@oscharko-dev/keiko-contracts/memory";
import {
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_STANDING_PROFILE_CAPS,
  retrieveMemoryContext,
  standingProfileWithout,
  type StandingProfile,
} from "@oscharko-dev/keiko-memory-retrieval";
import { publicConversationMemoryEntry } from "./memory-public-projection.js";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import {
  isMaintenanceDue,
  maybeRunAutoMaintenance,
  memoryMaintenanceAuditSink,
  memorySemanticizationMultipliers,
  resolveMaintenanceAutonomyMode,
  resolveMemoryRetentionPolicy,
  type AutoMaintenanceState,
} from "./memory-maintenance-handlers.js";
import {
  buildConversationRetrievalSignals,
  conversationFusionMode,
  retrieveMemoryWithZeroBudget,
  semanticRetrievalGateForText,
  retrievalRequestSignals,
} from "./memory-retrieval-signals.js";
import { memoriesUsedInConversationAnswer } from "./memory-answer-use.js";
import { awaitInitializedConversationReadiness } from "./gateway-readiness.js";
import {
  chatTurnBrowserSessionEnded,
  chatTurnBrowserSessionRefusal,
  chatTurnAdmittedAttempts,
  withChatTurnBrowserSessionAttempts,
  type ChatTurnOperation,
  withChatTurnBrowserSession,
} from "./chat-browser-session-authority.js";
import {
  extractCandidatesFromUserText,
  type CaptureContext,
  type CaptureOutcome,
} from "@oscharko-dev/keiko-memory-capture";
import {
  UiStoreError,
  isProjectAvailable,
  type Chat,
  type ChatGitChangeScope,
  type ChatMessage,
  type ChatTurnInspection,
  type Project,
} from "./store/index.js";
import {
  validateConversationPayload,
  validateConversationPayloadSafety,
  type ConversationAttachment,
} from "./conversation-validation.js";
import { validateProjectPath } from "./store/validation.js";
import {
  deriveChatGroundingScopeIdentity,
  parseExpectedGroundingScopeIdentity,
} from "./store/chat-grounding-scope-identity.js";
export { parseExpectedGroundingScopeIdentity } from "./store/chat-grounding-scope-identity.js";
import { redact } from "@oscharko-dev/keiko-security";
import {
  type UiHandlerDeps,
  currentAuditRedactString,
  currentConversationReady,
  currentConversationReadinessObservation,
  currentContextProfileForModel,
  currentGatewayConfig,
  currentRedactionSecrets,
} from "./deps.js";
// Issue #3400 (epic #3384, contract correction 4): the server-minted description authority
// (#3399) that admits model egress of git-change snapshot content outside a running Code task.
// Read-only consumption of the existing owning module — never redefined here.
import { authorizeGitDeliveryModelEgress } from "./gitDelivery/runBoundAuthority.js";
import {
  generateGitChangeChatDescription,
  gitChangeDescriptionAuthorityScopeFor,
} from "./gitChangeChatContext.js";
// Issue #3400 (epic #3384, Frozen Product Decision 6 / issue correction 1): the apply action
// routes ONLY through the existing body-only description application service (#3399), never
// through `executeGovernedPullRequest`'s coupled title+body+base update path. Read-only
// consumption of the existing owning module — never redefined here.
import type { PrDescriptionApplicationResult } from "./gitDelivery/prDescriptionTypes.js";
// Final-audit F5 (#3400): reuses the SAME admitted, per-(project, repository, PR) service factory
// this route group's own preview/approve/apply handlers already run through — never a second,
// independently-composed service surface (AGENTS.md §5).
import {
  resolvePrDescriptionApplicationServiceForRequest,
  type BoundBaseFields as PrDescriptionBaseFields,
  type PrDescriptionRouteOptions,
} from "./gitDelivery/prDescriptionRoutes.js";
// Re-derives the SAME trusted repository root the connect flow resolved, through the SAME
// git-membership check -- never a second, independently-drifting copy of that trust boundary.
import { resolveChatRepository } from "./gitChangeRepository.js";
import { observedGitRunner } from "./gitProcessActivity.js";
import { defaultGitProcessRunner } from "@oscharko-dev/keiko-git";
import {
  githubRemoteOriginFor,
  isGitHubIssueReaderAuthorized,
} from "./coding-context/githubIssueReaderAuthorization.js";
import { hasOnlyAllowedKeys } from "./gitDelivery/requestGuards.js";
import { processServerLogSink } from "./process-log-sink.js";
import { type RouteContext, type RouteResult, errorBody } from "./routes.js";
import {
  forgetActionFromOutcome,
  candidateActionFromOutcome,
  aRememberStatementWasRefused,
  previousUserMessageReader,
  recordForgetNotStored,
  rejectedActionFromOutcome,
  type ExplicitStatementContext,
} from "./memory-explicit-statements.js";
import {
  createMemoryForgetResolver,
  createMemoryTargetResolver,
} from "./memory-target-resolver.js";
import {
  memoryCapturePolicyForDeps,
  resolveMemoryCaptureAutonomyMode,
} from "./memory-capture-policy.js";
import { vaultAsQueryPort } from "./memory-query-port.js";
import {
  conversationMemoryScopes,
  resolveConversationMemoryContext,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { recordMemoryAudit } from "./memory-audit-handler.js";
import { recordRefusedStatementCaptureDecision } from "./memory-capture-audit.js";
import { markCommittedTurnForLearning } from "./memory-learning.js";
import { memoryTurnEnabled } from "./memory-enablement.js";
import { memoryAsAssembled } from "./memory-attempt-refresh.js";
import {
  allowMemoryCaptureOutcome,
  answerMemoryResult,
  emptyMemoryResult,
  memoryAsDelivered,
  memoryForPromptAssembly,
  memoryOffRememberNoticeFor,
  memoryRequestForRecall,
  protectMemoryPromptRequest,
  refusedMemoryStatement,
} from "./memory-turn-enablement.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { defaultChatModelId } from "./chat-default-model.js";
import { chatModelPicks, rememberChatModelChoice } from "./model-choice-handlers.js";
import {
  logChatCreationOpenedEvent,
  logChatCreationRejectionEvent,
  logChatAttachmentLimit,
  logChatRejectionEvent,
  logChatTurnStartedEvent,
  logChatContextSelection,
  logChatResponse,
  logGitChangeApply,
  logGitChangeDescriptionTargetDenied,
  logGitChangeTurnAuthorityEvent,
  type ChatReadinessObservation,
  type ChatRejectionReason,
  type GitChangeDescriptionTargetDenial,
  type GitChangeDescriptionTurnDenial,
} from "./chat-activity.js";
// #3557 review finding A: the one owning projection from a candidate model id to Activity Log
// evidence. `chatCapability` below delegates its resolution here too, so the "is this configured"
// answer a 400 response relies on and the answer the log line relies on can never drift apart.
import { modelIdEvidence, resolvedModelCapability } from "./observability/model-id-evidence.js";
import {
  contentFreeErrorClass,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import { emitGatewayErrorDiagnostic } from "./gateway-error-diagnostic.js";
import {
  assistantAnswerCut,
  assertUsableAssistantContent,
  isLegacyEmptyAssistantPlaceholder,
} from "./assistant-response.js";
import type { ConversationCompactionOutcome } from "./conversation-compaction.js";
import {
  persistChatCompactionEvidence,
  type ChatCompactionEvidenceInput,
} from "./chat-compaction-evidence.js";
import { enrichChatCompactionWithModelSummary } from "./chat-compaction-model-summary.js";
import { claimChatSummarySlot } from "./chat-compaction-model-call.js";
import { persistRequiredChatContinuityCheckpoint } from "./chat-continuity-checkpoint.js";
import { CHAT_TURN_WAIT_CANCELLED, runSerializedChatTurn } from "./chat-turn-serializer.js";
import {
  canonicalChatTurnGroundingScopeIdentity,
  canonicalChatTurnIdentityContent,
  canonicalChatTurnMemorySemantics,
} from "./chat-turn-identity.js";
import { createRequestCancellation } from "./request-cancellation.js";
import { createChatApprovalRequest } from "./chat-approval-continuation.js";
import {
  readBoundedRequestBody,
  RequestBodyCancelledError,
  RequestBodyTooLargeError,
} from "./bounded-request-body.js";
import {
  assertChatPathAllowed,
  projectReadable,
  userFacingProjects,
  type ReadabilityScope,
} from "./workspace-root-membership.js";
import {
  buildChatCompactionContextText,
  selectGatewayPromptAssembly,
  gatewayAssemblyOutputAllocation,
  type GatewayPromptAssembly,
} from "./chat-prompt-budget.js";
import {
  MAX_CONTEXT_MESSAGES,
  usableGatewayMessages,
  withGatewayConversationImages,
  type GatewayConversationMessage,
} from "./conversation-gateway.js";
import { beginAppSessionOperation } from "./coding-app-session/appSessionReadAuthority.js";
import { ConversationAttachmentStoreError } from "./conversation-attachment-store.js";
import {
  chatAttachmentAuthority,
  recordAskedTurnImages,
  regeneratedTurnAttachments,
  retainDeliveredTurnImages,
} from "./chat-turn-images.js";
import { githubOriginDigest } from "./github/repositoryOrigin.js";
import { JIRA_POD_REFUSALS, JiraPodRefusalFault } from "./chat-jira-pod-refusal.js";
export {
  MAX_CONTEXT_MESSAGES,
  conversationForGateway,
  usableGatewayMessages,
} from "./conversation-gateway.js";
export type { GatewayConversationMessage } from "./conversation-gateway.js";
export type { GatewayPromptAssembly } from "./chat-prompt-budget.js";

const CHAT_HISTORY_READ_LIMIT = MAX_CONTEXT_MESSAGES * 2;
const CHAT_SIDEBAR_LIST_LIMIT = 100;
const DEFAULT_CHAT_TITLE = "New chat";
// A canonical turn permits 256 kB of UTF-8 user text. JSON escaping can expand a valid string by
// up to six bytes per code unit, so retain a bounded envelope large enough to admit the contract's
// worst-case encoded content plus request metadata.
const MAX_BODY_BYTES = 2_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonObject(
  req: IncomingMessage,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | RouteResult> {
  let raw: string;
  try {
    raw = await readBoundedRequestBody(req, MAX_BODY_BYTES, signal);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return {
        status: 413,
        body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
      };
    }
    if (error instanceof RequestBodyCancelledError) return requestCancelledResult();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? {} : JSON.parse(raw);
  } catch {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body is not valid JSON.") };
  }
  if (!isRecord(parsed)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body must be a JSON object.") };
  }
  return parsed;
}

function isRouteResult(value: unknown): value is RouteResult {
  return isRecord(value) && typeof value.status === "number" && "body" in value;
}

/**
 * An identity call every "parsed value, or a typed `RouteResult` on failure" return below funnels
 * through, with `T` given explicitly at each call site rather than inferred. Without it, a
 * function whose branches return a bare parsed primitive in one place and a `RouteResult` object
 * literal in another gets reported as "returning different types" even though every branch is
 * assignable to the one declared union -- the checker sees each return's own narrower literal
 * type instead of the annotated union. Routing every return through this call gives the checker
 * the SAME concrete type (`T | RouteResult`) at every return statement in the function.
 */
function asParsedOrRouteResult<T>(value: T | RouteResult): T | RouteResult {
  return value;
}

function chatCapability(deps: UiHandlerDeps, modelId: string): ModelCapability | undefined {
  return resolvedModelCapability(deps, modelId);
}

function explicitChatModelId(body: Record<string, unknown>): string | undefined {
  return typeof body.modelId === "string" && body.modelId.length > 0 ? body.modelId : undefined;
}

function validateChatModelId(modelId: string, deps: UiHandlerDeps): RouteResult | undefined {
  const capability = chatCapability(deps, modelId);
  if (
    capability?.kind !== "chat" ||
    (deps.gatewayConfig !== undefined && currentGatewayConfig(deps) === undefined)
  ) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "modelId must be a configured chat model id."),
    };
  }
  return undefined;
}

async function pickProjectPath(
  body: Record<string, unknown>,
  deps: UiHandlerDeps,
  scope: ReadabilityScope,
): Promise<string> {
  const supplied =
    typeof body.projectPath === "string" && body.projectPath.length > 0
      ? body.projectPath
      : undefined;
  if (supplied !== undefined) {
    return validateProjectPath(supplied, { mustExist: true });
  }
  // A program-files row is only ever kept as a fallback for a folderless Chat, never a default pick.
  const listed = deps.store.listProjects();
  const readable = await Promise.all(listed.map((project) => projectReadable(project, scope)));
  const projects = listed.filter((_project, index) => readable[index] === true);
  const preferred = projects.find(
    (project) => project.path === deps.preferredProjectPath && isProjectAvailable(project),
  );
  if (preferred !== undefined) {
    return preferred.path;
  }
  const available = projects.find((project) => isProjectAvailable(project));
  if (available !== undefined) {
    return available.path;
  }
  // A person who has chosen no folder still gets a Chat: it is kept under the launch directory. When
  // that is Keiko's own program folder (ADR-0121 D9), the folder only keeps the Chat. The read
  // surface refuses it as a root (`pathIsDenied`), so it is listed unreadable and is never a
  // window's starting folder.
  return validateProjectPath(process.cwd(), { mustExist: true });
}

async function pickRegisteredProjectPath(
  body: Record<string, unknown>,
  deps: UiHandlerDeps,
  scope: ReadabilityScope,
): Promise<string> {
  const correlationId = scope.correlationId;
  try {
    const candidate = await pickProjectPath(body, deps, scope);
    await assertChatPathAllowed(candidate, deps, scope);
    const registered = resolveRegisteredWorkspaceProjectPath(deps.store, candidate, {
      preserveLegacyProjectIdentity: true,
    });
    if (registered !== candidate) await assertChatPathAllowed(registered, deps, scope);
    return registered;
  } catch (error) {
    if (error instanceof UiStoreError && error.code === "PROJECT_IDENTITY_CHANGED")
      logChatCreationIntent("refused", correlationId, "project-identity-changed");
    throw error;
  }
}

function ensureProject(
  deps: UiHandlerDeps,
  path: string,
  correlationId: string | undefined,
): Project {
  const existing = deps.store.listProjects().find((project) => project.path === path);
  if (existing !== undefined) {
    deps.store.updateProject(path, {});
    return existing;
  }
  const name = basename(path) || "Local workspace";
  return deps.store.createProject(path, name, correlationId);
}

function findChat(deps: UiHandlerDeps, projectPath: string, chatId: string): Chat | undefined {
  const chat = deps.store.findChatById(chatId);
  return chat?.projectPath === projectPath ? chat : undefined;
}

async function chatEnvelope(
  deps: UiHandlerDeps,
  project: Project,
  chat: Chat,
  scope: ReadabilityScope,
): Promise<Record<string, unknown>> {
  const projects = await Promise.all(
    userFacingProjects(deps.store.listProjects(), deps.managedTaskWorkspaceRoot).map(
      async (item) => ({
        ...item,
        available: isProjectAvailable(item),
        readable: await projectReadable(item, scope),
      }),
    ),
  );
  const chats = deps.store.listChats(project.path, CHAT_SIDEBAR_LIST_LIMIT);
  const messages = deps.store
    .listMessages(chat.id, CHAT_HISTORY_READ_LIMIT)
    .filter((message) => !isLegacyEmptyAssistantPlaceholder(message));
  return {
    project: {
      ...project,
      available: isProjectAvailable(project),
      readable: await projectReadable(project, scope),
    },
    chat,
    messages: browserChatMessages(messages),
    projects,
    chats,
  };
}

// Issue #154 — every conversation error message is scrubbed through redact() before it can
// reach the wire. GatewayError messages may carry the provider base URL, response body excerpts,
// or `Bearer …` tokens echoed back by the provider; UiStoreError messages may carry user-controlled
// path fragments. Redaction at this single boundary keeps gateway credentials and provider endpoints
// out of conversation error envelopes (AC #2 + AC #4).
//
// Epic #177 audit: read the LIVE gateway-derived secrets via currentRedactionSecrets(deps) so
// values added through PATCH /api/gateway/config after process start are scrubbed too. The
// `deps.redactionSecrets` field is the startup snapshot frozen by buildUiHandlerDeps and would
// miss any runtime-added apiKey/baseUrl.
export function redactErrorMessage(message: string, deps: UiHandlerDeps): string {
  return redact(message, currentRedactionSecrets(deps));
}

function gatewayErrorStatus(error: GatewayError): number {
  if (error.code === "GATEWAY_AUTHENTICATION") return 401;
  if (error.code === "GATEWAY_ATTEMPT_ADMISSION_DENIED") return 403;
  // KEIKO-0353: a circuit-open failure IS "temporarily unavailable" from the caller's
  // point of view — the same 503 the transport-error branch below already emits. The
  // breaker's own retryable=false signals internal auto-recovery, not that the client
  // should treat the outage as permanent, so it must not fall through to 502.
  if (error.code === "GATEWAY_CIRCUIT_OPEN") return 503;
  // A time limit that ran out, the caller's own included, is no answer from the provider.
  if (error.retryable || error instanceof TimeoutError) return 503;
  return 502;
}

// ADR-0173 D5 g25 — every GatewayError this path maps to a response also reaches the redacted
// operator diagnostic sink, the same symmetry `chat-stream-handlers.ts`'s SSE path already had.
// `emitDiagnostic` defaults on for the normal (response-returning) callers below and is turned off
// by the ONE caller that already emitted its own broader diagnostic for this exact error a moment
// earlier and calls back in purely to reuse the code/message mapping (`chat-stream-handlers.ts`'s
// `errorEvent`) — without it that caller would double-log the same failure.
function gatewayErrorResult(
  error: GatewayError,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  emitDiagnostic: boolean,
): RouteResult {
  if (emitDiagnostic) {
    emitGatewayErrorDiagnostic(deps, error, correlationId, "POST /api/desktop/chat", "chat.send");
  }
  const status = gatewayErrorStatus(error);
  return { status, body: errorBody(error.code, redactErrorMessage(error.message, deps)) };
}

class ChatPromptPreparationRejection extends Error {
  constructor(readonly result: RouteResult) {
    super("Desktop chat prompt preparation was rejected.");
  }
}

/** A provider attempt refused because the turn's browser session ended (#4673). */
class ChatTurnSessionEndedRejection extends ChatPromptPreparationRejection {}

const CHAT_TOOL_ERROR_RESPONSES: Readonly<
  Record<CatalogDispatchFault["status"], readonly [number, string, string]>
> = {
  denied: [403, "FORBIDDEN", "Chat tool access is not authorized for this turn."],
  invalid: [400, "INVALID_REQUEST", "Chat tool preparation was refused."],
  busy: [409, "CONFLICT", "Chat tools are busy. Wait for the active operation to finish."],
  cancelled: [499, "REQUEST_CANCELLED", "Request was cancelled."],
  timeout: [504, "CHAT_TOOL_TIMEOUT", "Chat tool preparation timed out."],
  failed: [503, "CHAT_TOOL_UNAVAILABLE", "Chat tools are currently unavailable."],
};

export function catalogDispatchErrorResult(
  error: CatalogDispatchFault,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  emitDiagnostic: boolean,
  site: readonly [operation: string, source: string] = ["POST /api/desktop/chat", "chat.send"],
): RouteResult {
  if (emitDiagnostic) emitGatewayErrorDiagnostic(deps, error, correlationId, ...site);
  if (error instanceof JiraPodRefusalFault) {
    // A state conflict the person can resolve (choose or verify the Jira Pod again), not a
    // permission question: 409, like the other refused scope states, with a closed code.
    const { code, message } = JIRA_POD_REFUSALS[error.readiness];
    return { status: 409, body: errorBody(code, message, correlationId) };
  }
  const [status, code, message] = CHAT_TOOL_ERROR_RESPONSES[error.status];
  return { status, body: errorBody(code, message, correlationId) };
}

export function desktopChatErrorResult(
  error: unknown,
  deps: UiHandlerDeps,
  correlationId?: string,
  emitDiagnostic = true,
): RouteResult {
  const readiness = mappedConversationReadinessError(error);
  if (readiness !== undefined) return readiness;
  if (error instanceof ChatPromptPreparationRejection) return error.result;
  if (error instanceof ConversationAttachmentStoreError) {
    return {
      status: 409,
      body: errorBody(
        "CONVERSATION_IMAGE_UNAVAILABLE",
        "Keiko keeps an attached image for a short time and for the current browser connection only, and this one is no longer available. Attach it again and ask once more.",
      ),
    };
  }
  if (error instanceof GatewayError) {
    return gatewayErrorResult(error, deps, correlationId, emitDiagnostic);
  }
  if (error instanceof CatalogDispatchFault)
    return catalogDispatchErrorResult(error, deps, correlationId, emitDiagnostic);
  if (error instanceof UiStoreError) {
    return {
      status: error.status,
      body: errorBody(error.code, redactErrorMessage(error.message, deps)),
    };
  }
  throw error;
}

export type SendDesktopChatRequest = Omit<
  DesktopChatSendRequestWire,
  "modelId" | "memory" | "documentContext" | "attachments" | "discussionMode"
> & {
  readonly modelId: DesktopChatSendRequestWire["modelId"];
  readonly turnModelOnly?: boolean;
  // Issue #148 — client-extracted document text. Already redacted by keiko-workspace at the
  // extraction boundary; the server passes these into a structured prompt block but does NOT
  // re-extract from disk (server-side modality enforcement is owned by issue #149).
  readonly documentContext: readonly ConversationDocumentContextWire[];
  // Issue #149 — image and document carrier descriptors (no payload bytes on the wire here;
  // attachments arriving via the conversation send path are kind/mime/size metadata the
  // validator uses to enforce modality+mime+size before the gateway is called).
  readonly attachments: readonly ConversationAttachment[];
  readonly memory: ParsedConversationMemoryRequest | undefined;
  // Issue #502 — optional colleague-discussion mode selected for THIS turn only. Turn-local: it
  // shapes the additive directive block on the latest user turn and is NEVER replayed into
  // compacted history. An unknown value is dropped to `undefined` (backward-compatible default).
  readonly discussionMode: DesktopChatSendRequestWire["discussionMode"];
  readonly attachmentAuthority?:
    | {
        readonly sessionId: string;
        readonly sessionRotationCount: number;
        readonly revalidate: () => boolean;
      }
    | undefined;
  /** How many model picks the person had made when the turn was sent (`chatModelPicks`). */
  readonly modelPicksAtSend?: number | undefined;
};

interface RegenerateDesktopChatRequest {
  readonly attachmentAuthority: SendDesktopChatRequest["attachmentAuthority"];
  readonly modelPicksAtSend: number;
  readonly turnModelOnly: boolean;
  readonly chatId: string;
  readonly projectPath: string;
  readonly assistantMessageId: string;
  readonly modelId: string | undefined;
  readonly memory: ParsedConversationMemoryRequest | undefined;
}

export type ParsedConversationMemoryRequest = Omit<
  ConversationMemoryRequestWire,
  "enabled" | "context"
> & {
  readonly enabled: boolean;
  readonly context: Record<string, unknown>;
};

function parseMemoryContext(value: unknown): Record<string, unknown> | RouteResult {
  if (!isRecord(value)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "memory.context must be an object.") };
  }
  return value;
}

function parseMemoryEnabled(raw: Record<string, unknown>): boolean | RouteResult {
  if (raw.enabled === undefined) return asParsedOrRouteResult<boolean>(true);
  if (typeof raw.enabled === "boolean") return asParsedOrRouteResult<boolean>(raw.enabled);
  return asParsedOrRouteResult<boolean>({
    status: 400,
    body: errorBody("BAD_REQUEST", "memory.enabled must be a boolean."),
  });
}

function parseMemoryBudget(raw: Record<string, unknown>): number | RouteResult | undefined {
  const budgetTokens = pickNumber(raw, "budgetTokens");
  if (budgetTokens === undefined) return undefined;
  if (Number.isFinite(budgetTokens) && Number.isInteger(budgetTokens) && budgetTokens >= 0) {
    return asParsedOrRouteResult<number>(budgetTokens);
  }
  return asParsedOrRouteResult<number>({
    status: 400,
    body: errorBody("BAD_REQUEST", "memory.budgetTokens must be a non-negative integer."),
  });
}

function parseMemoryMode(
  raw: Record<string, unknown>,
): ConversationMemoryRequestWire["mode"] | RouteResult {
  if (raw.mode === undefined) return undefined;
  return isCodingWorkbenchMode(raw.mode)
    ? raw.mode
    : { status: 400, body: errorBody("BAD_REQUEST", "memory.mode must be a valid autonomy mode.") };
}

// The originating product surface for this turn's capture (Issue #2550). Absent keeps the historical
// desktop attribution, so an un-migrated caller is byte-identical; an unrecognised value fails closed
// with 400 rather than silently degrading to desktop, matching parseMemoryMode.
function parseMemorySurface(
  raw: Record<string, unknown>,
): ConversationMemoryRequestWire["surface"] | RouteResult {
  if (raw.surface === undefined) return undefined;
  return isConversationMemoryCaptureSurfaceWire(raw.surface)
    ? raw.surface
    : {
        status: 400,
        body: errorBody("BAD_REQUEST", "memory.surface must be a valid capture surface."),
      };
}

type OptionalMemoryRequestFields = Omit<ParsedConversationMemoryRequest, "enabled" | "context">;

// The additive scalars, each absent-preserving so an un-migrated caller keeps the exact legacy shape.
function parseOptionalMemoryFields(
  raw: Record<string, unknown>,
): OptionalMemoryRequestFields | RouteResult {
  const budgetTokens = parseMemoryBudget(raw);
  if (isRouteResult(budgetTokens)) return budgetTokens;
  const mode = parseMemoryMode(raw);
  if (isRouteResult(mode)) return mode;
  const surface = parseMemorySurface(raw);
  if (isRouteResult(surface)) return surface;
  return {
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(surface !== undefined ? { surface } : {}),
  };
}

export function parseMemoryRequest(
  value: unknown,
): ParsedConversationMemoryRequest | RouteResult | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "memory must be an object.") };
  }
  const context = parseMemoryContext(value.context);
  if (isRouteResult(context)) return context;
  const enabled = parseMemoryEnabled(value);
  if (isRouteResult(enabled)) return enabled;
  const optional = parseOptionalMemoryFields(value);
  if (isRouteResult(optional)) return optional;
  return { enabled, ...optional, context };
}

const MAX_ATTACHMENT_ENTRIES = 16;
const CONTENT_FREE_ATTACHMENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function attachmentKind(value: unknown): ConversationAttachment["kind"] | undefined {
  return value === "image" || value === "document" ? value : undefined;
}

function validAttachmentSize(value: unknown): value is number {
  return (
    typeof value === "number" && value >= 0 && Number.isFinite(value) && Number.isInteger(value)
  );
}

function contentFreeAttachmentId(value: unknown): string | undefined {
  return typeof value === "string" && CONTENT_FREE_ATTACHMENT_ID.test(value) ? value : undefined;
}

function parseAttachmentEntry(value: unknown): ConversationAttachment | undefined {
  if (!isRecord(value)) return undefined;
  const kind = attachmentKind(value.kind);
  if (kind === undefined) return undefined;
  const mimeType = pickString(value, "mimeType");
  if (mimeType === undefined || mimeType.length === 0) return undefined;
  const sizeBytes = value.sizeBytes;
  if (!validAttachmentSize(sizeBytes)) return undefined;
  const id = contentFreeAttachmentId(value.id);
  return {
    kind,
    mimeType,
    sizeBytes,
    ...(id === undefined ? {} : { id }),
    ...pickedStrings(value, ["attachmentRef", "sha256", "name"]),
  };
}

/** The named fields that hold a string; every other one stays absent. */
function pickedStrings<Key extends string>(
  value: Record<string, unknown>,
  keys: readonly Key[],
): Partial<Record<Key, string>> {
  const picked: Partial<Record<Key, string>> = {};
  for (const key of keys) {
    const text = pickString(value, key);
    if (text !== undefined) picked[key] = text;
  }
  return picked;
}

// Check the original arrays before parsing any prefix. A successful turn consumes every
// staged descriptor, including images that follow documents in the combined list.
function attachmentCountRefusal(
  body: Record<string, unknown>,
  correlationId: string | undefined,
): RouteResult | undefined {
  const { attachments, documentContext } = body;
  if (
    (!Array.isArray(attachments) || attachments.length <= MAX_ATTACHMENT_ENTRIES) &&
    (!Array.isArray(documentContext) || documentContext.length <= MAX_DOCUMENT_CONTEXT_ENTRIES)
  )
    return undefined;
  logChatAttachmentLimit(correlationId);
  return {
    status: 400,
    body: errorBody(
      "BAD_REQUEST",
      `Send at most ${String(MAX_ATTACHMENT_ENTRIES)} attachments at a time.`,
    ),
  };
}

function parseAttachments(value: unknown): readonly ConversationAttachment[] {
  if (!Array.isArray(value)) return [];
  const out: ConversationAttachment[] = [];
  for (const entry of value) {
    const parsed = parseAttachmentEntry(entry);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

// Snapshot of the model capability registry the validator inspects. When a gateway config is
// loaded, the configured-capabilities path takes precedence so private models registered by
// .env participate in the modality check exactly as they do at chatCapability() lookup time.
// With no config, we fall back to the static built-in capability list — matches the same
// resolution semantics chatCapability() uses for the single-id check.
function modelCapabilityRegistry(deps: UiHandlerDeps): ReadonlyMap<string, ModelCapability> {
  const config = currentGatewayConfig(deps);
  const capabilities =
    config === undefined ? listCapabilities() : listConfiguredCapabilities(config);
  const registry = new Map<string, ModelCapability>();
  for (const capability of capabilities) {
    registry.set(capability.id, capability);
  }
  return registry;
}

function pickString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}
function pickNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" ? value : undefined;
}
export function parseClientTurnId(value: unknown): string | RouteResult | undefined {
  if (value === undefined) return undefined;
  // The value is an opaque idempotency key: inspect a trimmed copy only to reject blanks, while
  // preserving every accepted byte so retries cannot be normalized onto a different identity.
  if (
    typeof value !== "string" ||
    value.length > MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS ||
    value.trim().length === 0
  ) {
    return asParsedOrRouteResult<string>({
      status: 400,
      body: errorBody("BAD_REQUEST", "clientTurnId must be a bounded non-blank string."),
    });
  }
  return asParsedOrRouteResult<string>(value);
}

function validDraftSubmissionRevision(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
  );
}

function validDraftSubmissionWriteId(value: unknown): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value))
  );
}

function validDraftSubmission(
  value: Record<string, unknown>,
): DesktopChatSendRequestWire["draftSubmission"] {
  const { revision, writeId } = value;
  if (
    (revision === undefined && writeId === undefined) ||
    !validDraftSubmissionRevision(revision) ||
    !validDraftSubmissionWriteId(writeId)
  )
    return undefined;
  return {
    ...(revision === undefined ? {} : { revision }),
    ...(writeId === undefined ? {} : { writeId }),
  };
}

function parseChatDraftSubmission(
  value: unknown,
): DesktopChatSendRequestWire["draftSubmission"] | RouteResult {
  if (value === undefined) return undefined;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const submission = validDraftSubmission(value as Record<string, unknown>);
    if (submission !== undefined) return submission;
  }
  return { status: 400, body: errorBody("BAD_REQUEST", "Invalid Chat draft submission.") };
}

export function parseChatTurnAdmission(
  body: Record<string, unknown>,
): Pick<DesktopChatSendRequestWire, "clientTurnId" | "draftSubmission"> | RouteResult {
  const clientTurnId = parseClientTurnId(body.clientTurnId);
  if (isRouteResult(clientTurnId)) return clientTurnId;
  const draftSubmission = parseChatDraftSubmission(body.draftSubmission);
  if (isRouteResult(draftSubmission)) return draftSubmission;
  return clientTurnId === undefined ? {} : { clientTurnId, draftSubmission };
}

function sendRequestExtras(
  body: Record<string, unknown>,
):
  | Pick<
      SendDesktopChatRequest,
      | "memory"
      | "expectedSkillSelectionRevision"
      | "expectedGroundingScopeIdentity"
      | "clientTurnId"
      | "draftSubmission"
      | "uiLanguage"
      | "githubReviewPublication"
    >
  | RouteResult {
  const review = githubChatReviewRequest(body);
  if (review === undefined)
    return { status: 400, body: errorBody("BAD_REQUEST", "Invalid GitHub review choice.") };
  const expectedSkillSelectionRevision = parseExpectedSkillSelectionRevision(
    body.expectedSkillSelectionRevision,
  );
  if (isRouteResult(expectedSkillSelectionRevision)) return expectedSkillSelectionRevision;
  const memory = parseMemoryRequest(body.memory);
  if (isRouteResult(memory)) return memory;
  const admission = parseChatTurnAdmission(body);
  if (isRouteResult(admission)) return admission;
  const expectedGroundingScopeIdentity = parseExpectedGroundingScopeIdentity(
    body.expectedGroundingScopeIdentity,
  );
  if (isRouteResult(expectedGroundingScopeIdentity)) return expectedGroundingScopeIdentity;
  return {
    ...review,
    memory,
    ...(expectedSkillSelectionRevision === undefined ? {} : { expectedSkillSelectionRevision }),
    ...admission,
    ...(expectedGroundingScopeIdentity === undefined ? {} : { expectedGroundingScopeIdentity }),
  };
}

function sendContent(input: unknown): string | RouteResult {
  const content = typeof input === "string" ? input.trim() : "";
  if (
    content.length === 0 ||
    content.length > MAX_DESKTOP_CHAT_INPUT_CHARS ||
    Buffer.byteLength(content, "utf8") > MAX_DESKTOP_CHAT_INPUT_BYTES
  ) {
    return {
      status: 400,
      body: errorBody(
        "BAD_REQUEST",
        `content must be between 1 and ${String(MAX_DESKTOP_CHAT_INPUT_BYTES)} UTF-8 bytes.`,
      ),
    };
  }
  return content;
}

// The desktop picker persists its choice separately. A queued inference request carries
// its earlier model for that one turn and cannot change the picker on completion.
function turnModelOnly(ctx: RouteContext): boolean {
  return ctx.req.headers["x-keiko-chat-model-scope"] === "turn";
}

function sendRequestFromBody(
  body: Record<string, unknown>,
  ctx: RouteContext,
): SendDesktopChatRequest | RouteResult {
  const chatId = typeof body.chatId === "string" ? body.chatId : "";
  const projectPath = typeof body.projectPath === "string" ? body.projectPath : "";
  if (chatId.length === 0 || projectPath.length === 0) {
    return { status: 400, body: errorBody("BAD_REQUEST", "chatId and projectPath are required.") };
  }
  const content = sendContent(body.content);
  if (isRouteResult(content)) return content;
  const extras = sendRequestExtras(body);
  if (isRouteResult(extras)) return extras;
  return {
    chatId,
    projectPath,
    content,
    turnModelOnly: turnModelOnly(ctx),
    modelId: typeof body.modelId === "string" && body.modelId.length > 0 ? body.modelId : undefined,
    documentContext: parseDocumentContext(body.documentContext),
    attachments: parseAttachments(body.attachments),
    attachmentIntent:
      body.attachmentIntent === CONVERSATION_IMAGE_DELIVERY_INTENT
        ? CONVERSATION_IMAGE_DELIVERY_INTENT
        : undefined,
    discussionMode: parseDiscussionMode(body.discussionMode),
    ...extras,
  };
}

// Issue #502 — accepts a known DiscussionMode, otherwise drops to `undefined`. An unknown or
// missing value is NOT a request error (the field is optional and turn-local); it simply leaves
// the turn in the default no-mode behaviour.
function parseDiscussionMode(value: unknown): DiscussionMode | undefined {
  return isDiscussionMode(value) ? value : undefined;
}

function regenerateRequestFromBody(
  body: Record<string, unknown>,
  ctx: RouteContext,
  deps: UiHandlerDeps,
  modelPicksAtSend: number,
): RegenerateDesktopChatRequest | RouteResult {
  const chatId = typeof body.chatId === "string" ? body.chatId : "";
  const projectPath = typeof body.projectPath === "string" ? body.projectPath : "";
  const assistantMessageId =
    typeof body.assistantMessageId === "string" ? body.assistantMessageId : "";
  if (chatId.length === 0 || projectPath.length === 0 || assistantMessageId.length === 0) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "chatId, projectPath, and assistantMessageId are required."),
    };
  }
  const memory = parseMemoryRequest(body.memory);
  if (isRouteResult(memory)) return memory;
  return {
    chatId,
    projectPath,
    assistantMessageId,
    attachmentAuthority: chatAttachmentAuthority(deps, ctx.req),
    modelPicksAtSend,
    turnModelOnly: turnModelOnly(ctx),
    modelId: typeof body.modelId === "string" && body.modelId.length > 0 ? body.modelId : undefined,
    memory,
  };
}

function invalidChatModelResult(modelId: string, deps: UiHandlerDeps): RouteResult | undefined {
  const capability = chatCapability(deps, modelId);
  if (capability?.kind === "chat") {
    return deps.gatewayConfig === undefined || currentConversationReady(deps, modelId)
      ? undefined
      : unreadyChatModelResult();
  }
  return invalidConversationModelResult(capability !== undefined);
}

function unreadyChatModelResult(): RouteResult {
  return conversationModelNotReadyResult();
}

// Which readiness state refused the model: no current observation in this process, or a check that
// ran and failed. A model observed as ready yields none, since then readiness did not refuse it.
function readinessObservationOf(
  deps: UiHandlerDeps,
  modelId: string,
): ChatReadinessObservation | undefined {
  const observed = currentConversationReadinessObservation(deps, modelId);
  if (observed === undefined) return "unobserved";
  return observed ? undefined : "not-ready";
}

function logChatCreationRejection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  modelId: string,
  status: number,
): void {
  const modelKind = chatCapability(deps, modelId)?.kind ?? "unknown";
  logChatCreationRejectionEvent({
    correlationId: ctx.correlationId,
    status,
    reason: "configuration",
    modelKind,
    ...modelIdEvidence(modelId),
  });
}

export function logChatRejection(
  operation: "chat.send.rejected" | "chat.regeneration.rejected",
  correlationId: string | undefined,
  modelId: string,
  deps: UiHandlerDeps,
  status: number,
  reason: ChatRejectionReason = "readiness",
): void {
  logChatRejectionEvent(operation, {
    correlationId,
    status,
    reason,
    modelKind: chatCapability(deps, modelId)?.kind ?? "unknown",
    ...modelIdEvidence(modelId),
    readinessObservation:
      reason === "readiness" ? readinessObservationOf(deps, modelId) : undefined,
  });
}

function routeErrorFields(
  result: RouteResult,
): { readonly code: string; readonly message: string } | undefined {
  if (!isRecord(result.body) || !isRecord(result.body.error)) return undefined;
  const { code, message } = result.body.error;
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
}

function chatExecutionRejectionReason(result: RouteResult): ChatRejectionReason | undefined {
  const actual = routeErrorFields(result);
  if (actual?.code === "GROUNDING_SCOPE_CHANGED") return "grounding-scope";
  if (actual?.code === "NO_MODEL") return "readiness";
  const expected = routeErrorFields(conversationModelNotReadyResult());
  if (actual === undefined || expected === undefined) return undefined;
  return result.status === 400 &&
    actual.code === expected.code &&
    actual.message === expected.message
    ? "readiness"
    : undefined;
}

interface ChatReadinessRejectionContext {
  readonly operation: "chat.send.rejected" | "chat.regeneration.rejected";
  readonly correlationId: string | undefined;
}

export function createUserMessage(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
): ChatMessage {
  return deps.store.createMessage(
    {
      chatId: request.chatId,
      role: "user",
      content: request.content,
      documentContext: request.documentContext,
      timestamp: Date.now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    },
    "live-turn",
  );
}

export type DesktopChatTurnAdmission =
  | {
      readonly kind: "admitted";
      readonly userMessage: ChatMessage;
      readonly legacyTouchedUpdatedAt?: number | undefined;
    }
  | { readonly kind: "replay"; readonly response: DesktopChatSendResponse }
  | { readonly kind: "rejected"; readonly result: RouteResult };

export type DesktopChatTurnInspection =
  | { readonly kind: "continue" }
  | { readonly kind: "replay"; readonly response: DesktopChatSendResponse }
  | { readonly kind: "rejected"; readonly result: RouteResult };

export { canonicalChatTurnIdentityContent } from "./chat-turn-identity.js";

function desktopChatTurnIdentityContent(
  request: SendDesktopChatRequest,
  chat: Chat,
  modelId: string,
  memoryContext: ConversationMemoryRuntimeContext | undefined,
): string {
  return canonicalChatTurnIdentityContent({
    routeKind: "plain",
    ...(request.expectedSkillSelectionRevision === undefined
      ? {}
      : { expectedSkillSelectionRevision: request.expectedSkillSelectionRevision }),
    content: request.content,
    modelId,
    groundingScopeIdentity:
      request.expectedGroundingScopeIdentity ?? canonicalChatTurnGroundingScopeIdentity(chat),
    memory: canonicalChatTurnMemorySemantics(request.memory, memoryContext),
    documentContext: request.documentContext,
    attachments: request.attachments,
    discussionMode: request.discussionMode ?? null,
    ...(request.uiLanguage === "de" ? { uiLanguage: "de" } : {}),
    ...(request.githubReviewPublication === undefined
      ? {}
      : { githubReviewPublication: request.githubReviewPublication }),
  });
}

const TURN_CONFLICT_MESSAGES = {
  conflict: "The canonical chat turn identity conflicts with this request.",
  "in-progress": "The canonical chat turn is still in progress.",
  interrupted: "This chat turn was interrupted. Its partial answer is saved in the chat.",
} as const;

function turnConflictResult(kind: keyof typeof TURN_CONFLICT_MESSAGES): RouteResult {
  return {
    status: 409,
    body: errorBody(
      kind === "in-progress" ? "CHAT_TURN_IN_PROGRESS" : "CHAT_TURN_IDEMPOTENCY_CONFLICT",
      TURN_CONFLICT_MESSAGES[kind],
    ),
  };
}

export function chatClosedResult(chat: Chat): RouteResult | undefined {
  return chat.status === "closed"
    ? {
        status: 409,
        body: errorBody("CHAT_CLOSED", "The chat is closed and cannot accept new turns."),
      }
    : undefined;
}

function desktopChatReplayResponse(
  deps: UiHandlerDeps,
  chat: Chat,
  turn: Extract<ChatTurnInspection, { readonly kind: "replay" }>,
): DesktopChatSendResponse {
  return {
    chat: deps.store.findChatById(chat.id) ?? chat,
    messages: browserChatMessages([turn.userMessage, turn.assistantMessage]),
  };
}

export function inspectDesktopChatTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
): DesktopChatTurnInspection {
  const { request, chat, turnIdentityContent } = prepared;
  const skillRefusal = markdownSkillSelectionRefusal(
    deps,
    chat.id,
    request.expectedSkillSelectionRevision,
  );
  if (skillRefusal !== undefined) return { kind: "rejected", result: skillRefusal };
  if (request.clientTurnId === undefined) return { kind: "continue" };
  const inspection = deps.store.inspectChatTurn(
    request.chatId,
    request.clientTurnId,
    turnIdentityContent,
  );
  if (inspection.kind === "missing" || inspection.kind === "retryable") {
    return { kind: "continue" };
  }
  if (inspection.kind === "replay") {
    return { kind: "replay", response: desktopChatReplayResponse(deps, chat, inspection) };
  }
  return { kind: "rejected", result: turnConflictResult(inspection.kind) };
}

/** The question is kept with all it carried, so a turn that fails later still shows its pictures. */
export function admitDesktopChatTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  correlationId: string | undefined,
): DesktopChatTurnAdmission {
  const admission = admitQuestion(deps, prepared, correlationId);
  if (admission.kind !== "admitted") return admission;
  try {
    recordAskedTurnImages(deps, prepared.request, admission.userMessage.id, correlationId);
  } catch (error) {
    // Nothing was asked yet: the turn settles, so sending again is not refused as still running.
    settleRejectedDesktopChatTurn(deps, prepared, admission);
    throw error;
  }
  return admission;
}

function admitQuestion(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  correlationId: string | undefined,
): DesktopChatTurnAdmission {
  const { request, chat, turnIdentityContent } = prepared;
  if (request.clientTurnId === undefined) {
    const userMessage = createUserMessage(deps, request);
    // Captured synchronously right after the insert (SQLite calls cannot interleave here):
    // the exact updated_at value our createMessage touch wrote. The rejection-path restore
    // compare-and-sets against it so a concurrent accepted update keeps its newer recency.
    const legacyTouchedUpdatedAt = deps.store.findChatById(request.chatId)?.updatedAt;
    return { kind: "admitted", userMessage, legacyTouchedUpdatedAt };
  }
  const admission = deps.store.admitChatTurn(
    request.clientTurnId,
    {
      chatId: request.chatId,
      role: "user",
      content: request.content,
      documentContext: request.documentContext,
      timestamp: Date.now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    },
    {
      identityContent: turnIdentityContent,
      draftSubmission: request.draftSubmission,
      correlationId,
    },
  );
  if (admission.kind === "admitted") return admission;
  if (admission.kind === "replay") {
    return { kind: "replay", response: desktopChatReplayResponse(deps, chat, admission) };
  }
  return { kind: "rejected", result: turnConflictResult(admission.kind) };
}

export function completeDesktopChatTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  userMessage: ChatMessage,
  assistantMessage: ChatMessage,
): readonly [ChatMessage, ChatMessage] {
  const { request, turnIdentityContent } = prepared;
  if (request.clientTurnId === undefined)
    return [deps.store.findMessageById(userMessage.id) ?? userMessage, assistantMessage];
  const completion = deps.store.completeChatTurn(
    request.chatId,
    request.clientTurnId,
    turnIdentityContent,
    assistantMessage.id,
  );
  if (completion.kind === "conflict") {
    throw new UiStoreError("INTERNAL", "Canonical chat turn completion conflicted.", 500);
  }
  return [completion.userMessage, completion.assistantMessage];
}

export function failDesktopChatTurn(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  terminalState: "failed" | "cancelled" = "failed",
): void {
  if (request.clientTurnId !== undefined) {
    deps.store.failChatTurn(request.chatId, request.clientTurnId, terminalState);
  }
}

// A turn rejected after admission but before any provider output must leave no state behind:
// ledger turns settle through the turn record, but for a legacy request (no clientTurnId) the
// ledger no-ops, so the just-admitted user row is discarded — restoring the pre-#3182
// invariant that a rejected legacy request has no side effect. Post-provider failures keep
// the row on purpose: the send was attempted and history stays honest.
export interface AdmittedTurnHandle {
  readonly userMessage: ChatMessage;
  readonly legacyTouchedUpdatedAt?: number | undefined;
}

export function settleRejectedDesktopChatTurn(
  deps: UiHandlerDeps,
  prepared: Pick<PreparedDesktopChatSend, "request" | "chat">,
  admitted: AdmittedTurnHandle,
  terminalState: "failed" | "cancelled" = "failed",
): void {
  const { request } = prepared;
  if (request.clientTurnId !== undefined) {
    deps.store.failChatTurn(request.chatId, request.clientTurnId, terminalState);
    return;
  }
  // The pre-admission updatedAt undoes the createMessage touch so a rejected legacy request
  // cannot promote its chat in the recency-ordered history; the admission-time touch value
  // makes that rollback a compare-and-set, so a concurrent accepted update survives.
  deps.store.discardLegacyTurnUserMessage(
    request.chatId,
    admitted.userMessage.id,
    prepared.chat.updatedAt,
    admitted.legacyTouchedUpdatedAt,
  );
}

/**
 * A turn whose browser session ended settles as cancelled, like every other session check (#4673).
 * A turn that already dispatched a provider attempt, a compaction summary or its answer, keeps its
 * user row as the evidence of that send; one that never reached the provider leaves no state.
 */
export function settleBrowserSessionEndedTurn(
  deps: UiHandlerDeps,
  prepared: Pick<PreparedDesktopChatSend, "request" | "chat">,
  admitted: AdmittedTurnHandle,
): void {
  if (chatTurnAdmittedAttempts(deps) > 0) failDesktopChatTurn(deps, prepared.request, "cancelled");
  else settleRejectedDesktopChatTurn(deps, prepared, admitted, "cancelled");
}

export function settleFailedChatPromptPreparation(
  deps: UiHandlerDeps,
  prepared: Pick<PreparedDesktopChatSend, "request" | "chat">,
  admitted: AdmittedTurnHandle,
  error: unknown,
  signal: AbortSignal,
): void {
  if (error instanceof ChatTurnSessionEndedRejection) {
    settleBrowserSessionEndedTurn(deps, prepared, admitted);
    return;
  }
  const cancelled =
    signal.aborted ||
    error instanceof CancelledError ||
    (error instanceof Error && error.name === "AbortError");
  settleRejectedDesktopChatTurn(deps, prepared, admitted, cancelled ? "cancelled" : "failed");
}

export function settlePromptPreparationRejection(
  deps: UiHandlerDeps,
  prepared: Pick<PreparedDesktopChatSend, "request" | "chat">,
  admitted: AdmittedTurnHandle,
  error: unknown,
): boolean {
  if (!(error instanceof ChatPromptPreparationRejection)) return false;
  if (error instanceof ChatTurnSessionEndedRejection) {
    settleBrowserSessionEndedTurn(deps, prepared, admitted);
  } else {
    settleRejectedDesktopChatTurn(deps, prepared, admitted);
  }
  return true;
}

/** The committed answer of a turn: named as unfinished first, when it is. */
export function createKeptAssistantMessage(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  answer: KeptChatAnswer,
  modelId: string,
  userMessage: ChatMessage,
  correlationId: string,
): ChatMessage {
  const content = withGitHubPodNotice(deps.chatGitHubUnavailableNotice, answer.content);
  markCutAnswer(deps, userMessage.id, { ...answer, content }, correlationId);
  return createAssistantMessage(deps, request, content, modelId, userMessage);
}

export function createAssistantMessage(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  content: string,
  modelId: string,
  userMessage: ChatMessage,
): ChatMessage {
  assertUsableAssistantContent(content, modelId);
  return deps.store.createTurnAssistant(userMessage.id, {
    chatId: request.chatId,
    role: "assistant",
    content,
    timestamp: Date.now(),
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
}

export { emptyMemoryResult };

function recordConversationMemoryRetrieval(
  deps: UiHandlerDeps,
  context: ConversationMemoryRuntimeContext,
  memories: readonly { readonly memoryId: string }[],
): void {
  if (memories.length === 0) {
    return;
  }
  const event: MemoryAuditEvent = {
    schemaVersion: "1",
    kind: "memory:retrieved",
    eventId: randomUUID(),
    occurredAt: Date.now(),
    initiatorSurface: "conversation-center",
    summary:
      memories.length === 1
        ? "Retrieved 1 memory for a conversation request."
        : `Retrieved ${String(memories.length)} memories for a conversation request.`,
    scopes: conversationMemoryScopes(context),
    matchedMemoryIds: memories.map((memory) => memory.memoryId as MemoryId),
  };
  recordMemoryAudit(
    {
      evidenceStore: deps.evidenceStore,
      redactString: currentAuditRedactString(deps),
      ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics }),
    },
    event,
  );
}

// The candidate-id gathering, semantic scoring, and strength projection that both this chat path and
// the BFF /api/memory/context route need now live in ONE place — memory-retrieval-signals.ts — so the
// two surfaces cannot drift (#204, O-F4). See buildConversationRetrievalSignals.

function toMemoryResult(
  retrieval: ReturnType<typeof retrieveMemoryContext>,
  profile: StandingProfile = EMPTY_STANDING_PROFILE,
  profileRetrievedCount = 0,
  semanticFloor?: number,
): ConversationMemoryResultWire {
  const profileWire = standingProfileWire(profile);
  return {
    context: {
      ...(profileWire.entries.length > 0 || (profileWire.droppedCount ?? 0) > 0
        ? { profile: profileWire }
        : {}),
      ...(profileRetrievedCount > 0 ? { profileRetrievedCount } : {}),
      ...(semanticFloor !== undefined ? { semanticFloor } : {}),
      // A fact the profile supplies anyway was not held back from the answer.
      ...(retrieval.lexicalEvidence === undefined
        ? {}
        : { lexicalEvidence: retrieval.lexicalEvidence }),
      belowFloorCount: retrieval.omitted.filter(
        (entry) =>
          entry.reason === "below-threshold" &&
          !profile.entries.some((fact) => fact.id === entry.memoryId),
      ).length,
      enabled: true,
      text: retrieval.contextBlock.text,
      memories: retrieval.contextBlock.memories.map(publicConversationMemoryEntry),
      budget: retrieval.budget,
    },
    actions: [],
  };
}

// Process-lifetime rate-limit cursor for autonomous maintenance (#204, O-V4). One loopback server =
// one cursor, so the >=6h interval is honoured across chat turns. It is module state, so every test
// server in one test file shares it: a suite that needs a fresh interval resets it with
// `resetChatAutoMaintenanceCursorForTests`. Auto-maintenance is on by default and can be disabled
// with KEIKO_MEMORY_AUTO_MAINTAIN=0.
const memoryMaintenanceCursor: AutoMaintenanceState = {};

/** Starts the next chat turn of this process with no maintenance pass on record (tests only). */
export function resetChatAutoMaintenanceCursorForTests(): void {
  delete memoryMaintenanceCursor.lastRunAtMs;
}

// Opportunistic, bounded, rate-limited (#204, O-V4) maintenance fired once memory is in use. The
// pass short-circuits on the cursor almost every turn and never throws into the chat path.
//
// GOVERNED (ADR-0146 D2): this sweep shares the promotion lever with at-capture promotion, so it is
// handed the SAME effective posture — the operator's persisted memory mode clamped by the
// deployment ceiling. In "Ask for approval" it promotes nothing; an unresolvable posture fails
// closed to exactly that.
export function maybeRunChatAutoMaintenance(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  state: AutoMaintenanceState = memoryMaintenanceCursor,
  nowMs: number = Date.now(),
  // The triggering chat request's own correlation id, when known (ADR-0173 D5 / g12). This pass
  // is genuinely background-originated (opportunistic, rate-limited, may run well after the turn
  // that triggered it), so it mints its own id below rather than reusing the request's outright —
  // but a known request id still rides as `parentCorrelationId` so an operator can join this
  // pass's diagnostics back to the request that opportunistically triggered it.
  requestCorrelationId?: string,
): void {
  if (deps.env.KEIKO_MEMORY_AUTO_MAINTAIN === "0") return;
  if (!isMaintenanceDue(state.lastRunAtMs, nowMs)) return;
  // Minted ONCE here, at the start of this maintenance pass, rather than inside each helper's own
  // catch block: the retention-policy read, the autonomy-mode read, and the maintenance sweep
  // itself are three separate failure points of the SAME pass, and used to mint three disconnected
  // ids — making it impossible for an operator to tell they came from one invocation (ADR-0173 D5
  // / g12).
  const correlationId = randomUUID();
  const multipliers = memorySemanticizationMultipliers(deps.env);
  const retention = resolveMemoryRetentionPolicy(deps, correlationId);
  // A malformed retention setting disables only the retention phase. The resolver already emits a
  // diagnostic; promotion, consolidation, supersession, and fade must keep running so one invalid
  // optional setting cannot silently suspend all pre-existing vault maintenance.
  const retentionPolicy = retention.ok ? retention.policy : undefined;
  maybeRunAutoMaintenance(vault, memoryMaintenanceAuditSink(deps), state, {
    nowMs,
    enabled: true,
    correlationId,
    autonomyMode: resolveMaintenanceAutonomyMode(deps, correlationId),
    ...(multipliers !== undefined ? { decayHalfLifeMultiplierByType: multipliers } : {}),
    ...(retentionPolicy !== undefined ? { retentionPolicy } : {}),
    onFailure: (error): void => {
      emitServerDiagnostic(deps.diagnostics, {
        correlationId,
        timestamp: new Date(Date.now()).toISOString(),
        operation: "chat.memory.auto-maintenance",
        source: "chat.memory.maintenance",
        errorClass: contentFreeErrorClass(error),
        message: "chat-memory-auto-maintenance-failed",
        ...(requestCorrelationId === undefined
          ? {}
          : { parentCorrelationId: requestCorrelationId }),
      });
    },
  });
}

// Build the embedding/strength/diversity signals and run scoped retrieval — the shared pipeline the
// BFF route also uses (#204, O-F2/O-F3/O-F4/O-P1). semanticById is gated on the secondary-model
// egress check; all signals are passed only when present so a fresh vault ranks byte-identically, and
// conversation recall defaults to RRF unless KEIKO_MEMORY_FUSION=weighted-sum is set.
// Provisional: fewer retrieved memories than the shared default of 12, because the standing profile
// now carries the facts that apply to every answer. Lab measurement of answer accuracy against
// over-application sets the final value (#4228).
export const CHAT_MAX_RETRIEVED_MEMORIES = 6;

// The retrieval and, when semantic scores took part, the floor those scores were judged against.
interface ChatMemoryRetrieval {
  readonly retrieval: ReturnType<typeof retrieveMemoryContext>;
  readonly semanticFloor?: number;
}

async function retrieveChatMemory(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[],
  content: string,
  budgetTokens: number | undefined,
  nowMs: number,
  {
    profile,
    signal,
  }: { readonly profile: StandingProfile; readonly signal?: AbortSignal | undefined },
): Promise<ChatMemoryRetrieval> {
  const port = vaultAsQueryPort(vault);
  if (budgetTokens === 0) {
    return { retrieval: retrieveMemoryWithZeroBudget(deps, port, scopes, nowMs) };
  }
  const signals = await buildConversationRetrievalSignals(
    deps,
    vault,
    content,
    scopes,
    nowMs,
    semanticRetrievalGateForText(deps, content, memoryCapturePolicyForDeps(deps)),
    signal,
  );
  const retrieval = retrieveMemoryContext(
    {
      scopes,
      queryText: content,
      ...(budgetTokens !== undefined ? { budgetTokens } : {}),
      ...retrievalRequestSignals(signals),
      fusion: conversationFusionMode(deps),
      // #4228: only memories the question is about. A profile fact the question names is
      // retrieved too and then leaves the profile for this answer (standingProfileWithout).
      strictRelevanceFloor: true,
      strictRelevanceProfile: "chat",
      wordBackground: deps.store.messageWordCounts(),
      maxIncluded: CHAT_MAX_RETRIEVED_MEMORIES,
      ...(profile.entries.length > 0
        ? { standingProfileIds: new Set(profile.entries.map((entry) => entry.id)) }
        : {}),
      // Eligibility is evaluated when text is selected, after the asynchronous query finished.
      nowMs: Date.now(),
    },
    port,
  );
  return {
    retrieval,
    ...(signals.semanticMinScore !== undefined ? { semanticFloor: signals.semanticMinScore } : {}),
  };
}

// The profile facts recall sent at least as fully as the profile would: a retrieved excerpt clipped
// shorter than the profile line leaves the line in place, so no part of a fact is lost.
function wholeRetrievedIds(
  retrieval: ReturnType<typeof retrieveMemoryContext>,
  profile: StandingProfile,
): ReadonlySet<MemoryId> {
  const profileText = new Map(profile.entries.map((entry) => [entry.id, entry.text]));
  return new Set(
    retrieval.contextBlock.memories
      .filter((item) => item.bodyExcerpt.length >= (profileText.get(item.memoryId)?.length ?? 0))
      .map((item) => item.memoryId),
  );
}

function standingProfileForAnswer(
  vault: MemoryVaultStore,
  userId: ConversationMemoryRuntimeContext["userId"],
  nowMs: number,
  budgetTokens: number,
): StandingProfile {
  return standingProfileForUser(vault, userId, nowMs, {
    ...DEFAULT_STANDING_PROFILE_CAPS,
    maxTokens: Math.max(0, Math.min(DEFAULT_STANDING_PROFILE_CAPS.maxTokens, budgetTokens)),
  });
}

export async function buildMemoryResult(
  request: SendDesktopChatRequest,
  deps: UiHandlerDeps,
  context: ConversationMemoryRuntimeContext,
  signal?: AbortSignal,
): Promise<ConversationMemoryResultWire> {
  const memory = memoryRequestForRecall(deps, request.memory);
  if (memory === undefined) return emptyMemoryResult(false);
  const vault = deps.memoryVault;
  if (vault === undefined || !memory.enabled) {
    return emptyMemoryResult(memory.enabled);
  }
  const budgetTokens = memory.budgetTokens;
  if (budgetTokens === 0) {
    return emptyMemoryResult(true);
  }
  signal?.throwIfAborted();
  const nowMs = Date.now();
  // Maintenance may change eligibility or remove records. Complete it before choosing any text
  // for this answer, so its own sweep cannot invalidate a selection made in the same turn.
  maybeRunChatAutoMaintenance(deps, vault);
  // The profile is part of the person's memory budget; retrieval gets what it leaves.
  const memoryBudget = budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const profile = standingProfileForAnswer(vault, context.userId, nowMs, memoryBudget);
  const { retrieval, semanticFloor } = await retrieveChatMemory(
    deps,
    vault,
    conversationMemoryScopes(context),
    request.content,
    Math.max(0, memoryBudget - profile.tokens),
    nowMs,
    { profile, signal },
  );
  signal?.throwIfAborted();
  if (!memoryTurnEnabled(deps, memory)) return emptyMemoryResult(false);
  // Recall awaits a model. Re-read the current profile afterwards: a confirmed forget, edit or
  // eligibility change during that wait must govern this new answer. Completed answer evidence
  // keeps its own immutable selection. Retrieval has spent only its reserved part of the budget.
  const currentProfile = standingProfileForAnswer(
    vault,
    context.userId,
    Date.now(),
    memoryBudget - retrieval.budget.used,
  );
  // A profile fact the question is about reaches the answer once, with the retrieved memories.
  const retrievedIds = wholeRetrievedIds(retrieval, currentProfile);
  const answerProfile = standingProfileWithout(currentProfile, retrievedIds);
  const result = toMemoryResult(
    retrieval,
    answerProfile,
    currentProfile.entries.length - answerProfile.entries.length,
    semanticFloor,
  );
  recordConversationMemoryRetrieval(deps, context, result.context.memories);
  return result;
}

export function recordConversationMemoryUse(
  deps: UiHandlerDeps,
  memory: ConversationMemoryResultWire,
  assistantText: string,
  context: ConversationMemoryRuntimeContext | undefined,
): void {
  const vault = deps.memoryVault;
  if (vault === undefined || context === undefined || memory.context.memories.length === 0) return;
  const usedIds = memoriesUsedInConversationAnswer(
    vault,
    conversationMemoryScopes(context),
    memory.context.memories,
    assistantText,
  );
  if (usedIds.length > 0) {
    vault.recordUse(usedIds, Date.now(), context.conversationId);
  }
}

function canonicalCaptureSeed(
  input: ConversationMemoryRuntimeContext,
  clientTurnId: string,
  lane: number,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "canonical-memory-capture-v1",
        input.userId,
        input.workspaceId,
        input.projectId,
        input.conversationId,
        clientTurnId,
        lane,
      ]),
    )
    .digest("hex");
}

function canonicalCaptureId(seed: string, kind: "memory" | "proposal", ordinal: number): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([seed, kind, ordinal]))
    .digest("hex");
  return `canonical-${digest}`;
}

function buildCaptureContext(
  input: ConversationMemoryRuntimeContext,
  sourceSurface: NonNullable<CaptureContext["sourceSurface"]>,
  clientTurnId?: string,
  lane = 0,
): CaptureContext {
  if (clientTurnId === undefined) {
    return {
      userId: input.userId,
      sourceSurface,
      nowMs: Date.now(),
      newMemoryId: () => randomUUID() as MemoryId,
      newProposalId: () => randomUUID() as MemoryProposalId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      conversationId: input.conversationId,
    };
  }
  const seed = canonicalCaptureSeed(input, clientTurnId, lane);
  let memoryOrdinal = 0;
  let proposalOrdinal = 0;
  return {
    userId: input.userId,
    sourceSurface,
    nowMs: Date.now(),
    newMemoryId: () => canonicalCaptureId(seed, "memory", memoryOrdinal++) as MemoryId,
    newProposalId: () =>
      canonicalCaptureId(seed, "proposal", proposalOrdinal++) as MemoryProposalId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    conversationId: input.conversationId,
  };
}

async function captureActionFromOutcome(
  outcome: CaptureOutcome,
  deps: UiHandlerDeps,
  mode: CodingWorkbenchMode,
  surface: ConversationMemoryCaptureSurfaceWire,
  canonicalCapture: boolean,
  statement: ExplicitStatementContext,
): Promise<ConversationMemoryActionWire | null> {
  switch (outcome.kind) {
    case "candidate":
      return candidateActionFromOutcome(
        outcome,
        deps,
        mode,
        surface,
        canonicalCapture,
        statement.correlationId,
      );
    case "update":
      return {
        kind: "update",
        memoryId: String(outcome.operation.memoryId),
        bodyPatch: outcome.operation.bodyPatch,
      };
    case "forget":
      return forgetActionFromOutcome(outcome, deps, statement.correlationId);
    case "rejected":
      if (outcome.statement === "remember") {
        recordRefusedStatementCaptureDecision(
          deps,
          mode,
          surface,
          statement.scopes,
          outcome.reason,
          statement.correlationId,
        );
      }
      return rejectedActionFromOutcome(outcome, deps, statement);
    case "supersession":
      return null;
  }
}

function previousContent(
  messages: readonly { readonly role: string; readonly content: string }[],
  ordinal: number,
): string | undefined {
  for (let index = Math.min(ordinal, messages.length) - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return message.content;
  }
  return undefined;
}

function captureActionsFromOutcomes(
  outcomes: readonly CaptureOutcome[],
  deps: UiHandlerDeps,
  mode: CodingWorkbenchMode,
  surface: ConversationMemoryCaptureSurfaceWire,
  canonicalCapture: boolean,
  statement: ExplicitStatementContext,
): Promise<ConversationMemoryActionWire[]> {
  return outcomes.reduce<Promise<ConversationMemoryActionWire[]>>(async (previous, outcome) => {
    const actions = await previous;
    if (!allowMemoryCaptureOutcome(deps, outcome)) return actions;
    const action = await captureActionFromOutcome(
      outcome,
      deps,
      mode,
      surface,
      canonicalCapture,
      statement,
    );
    if (action !== null) actions.push(action);
    return actions;
  }, Promise.resolve([]));
}

// What capture makes of the person's words in this turn. The same pure extraction serves the answer,
// which must know before it is written whether a remember request will be refused, and the capture
// that runs once the turn is committed.
function turnCaptureOutcomes(
  request: SendDesktopChatRequest,
  vault: MemoryVaultStore,
  deps: UiHandlerDeps,
  context: ConversationMemoryRuntimeContext,
  previousMessage = previousUserMessageReader(deps, request.content, context.conversationId),
): readonly CaptureOutcome[] {
  return extractCandidatesFromUserText(
    request.content,
    buildCaptureContext(
      context,
      requestMemorySurface(request, context.sourceSurface),
      request.clientTurnId,
    ),
    {
      ...memoryCapturePolicyForDeps(deps, {
        resolver: createMemoryTargetResolver(vault),
        rememberScopeKind: "user",
        forgetResolver: createMemoryForgetResolver(vault, {
          scopes: conversationMemoryScopes(context),
          conversationId: context.conversationId,
          lastTurnStartedAt: () => previousMessage()?.timestamp,
          previousMessageId: () => previousMessage()?.id,
          previousStatement: () => previousMessage()?.content,
        }),
      }),
    },
  );
}

// What the answer must know about this turn's own remember request before it is written.
function rememberNoticeForTurn(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
): string | undefined {
  const memoryOff = memoryOffRememberNoticeFor(deps, request);
  if (memoryOff !== undefined) return memoryOff;
  return rememberRequestRefused(deps, request) ? CONVERSATION_REMEMBER_REFUSED_NOTICE : undefined;
}

// A person's own "Merke dir" that Keiko refuses must not be answered as stored (#4213).
export function rememberRequestRefused(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
): boolean {
  if (!memoryTurnEnabled(deps, request.memory) || deps.memoryVault === undefined) return false;
  const projectPath = normalizeDesktopProjectPath(request.projectPath, deps);
  if (isRouteResult(projectPath)) return false;
  const context = resolveConversationMemoryContext(deps, projectPath, request.chatId);
  if (isRouteResult(context)) return false;
  return rememberRequestRefusedIn(deps, request, context);
}

// The same decision for a turn whose memory context is already resolved, such as a grounded answer.
export function rememberRequestRefusedIn(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  context: ConversationMemoryRuntimeContext,
): boolean {
  const vault = deps.memoryVault;
  if (!memoryTurnEnabled(deps, request.memory) || vault === undefined) return false;
  const outcomes = turnCaptureOutcomes(request, vault, deps, context);
  return aRememberStatementWasRefused(vault, deps, request.memory?.mode, outcomes);
}

function captureMemoryActions(
  request: SendDesktopChatRequest,
  deps: UiHandlerDeps,
  memoryContext: ConversationMemoryRuntimeContext,
  correlationId: string,
  userMessageId?: string,
): Promise<readonly ConversationMemoryActionWire[]> {
  if (deps.memoryVault === undefined) {
    return Promise.resolve([]);
  }
  const context = contextWithMessageSurface(memoryContext, deps.store, userMessageId);
  const previousMessage = previousUserMessageReader(deps, request.content, context.conversationId);
  const outcomes = turnCaptureOutcomes(request, deps.memoryVault, deps, context, previousMessage);
  recordForgetNotStored(request.content, outcomes, correlationId);
  const mode = resolveMemoryCaptureAutonomyMode(deps, request.memory?.mode);
  const surface = request.memory?.surface ?? "desktop";
  return captureActionsFromOutcomes(
    outcomes,
    deps,
    mode,
    surface,
    request.clientTurnId !== undefined,
    {
      scopes: conversationMemoryScopes(context),
      previousStatement: () => previousMessage()?.content,
      correlationId,
    },
  );
}

export async function collectMemoryActions(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  memoryContext: ConversationMemoryRuntimeContext | undefined,
  correlationId: string = UNKNOWN_CORRELATION_ID,
  userMessageId?: string,
): Promise<readonly ConversationMemoryActionWire[]> {
  const refusal = refusedMemoryStatement(deps, request, correlationId);
  if (refusal !== undefined) return refusal;
  if (memoryContext === undefined) {
    return [];
  }
  return captureMemoryActions(request, deps, memoryContext, correlationId, userMessageId);
}

function recordPostCommitMemoryFailure(
  deps: UiHandlerDeps,
  correlationId: string,
  operation: string,
  error: unknown,
): void {
  emitServerDiagnostic(deps.diagnostics, {
    correlationId,
    timestamp: new Date(Date.now()).toISOString(),
    operation,
    source: "chat.memory.post-commit",
    errorClass: contentFreeErrorClass(error),
    message: "chat-memory-post-commit-side-effect-failed",
  });
}

function runPostCommitMemoryEffect(
  deps: UiHandlerDeps,
  correlationId: string,
  operation: string,
  effect: () => void,
): void {
  try {
    effect();
  } catch (error) {
    recordPostCommitMemoryFailure(deps, correlationId, operation, error);
  }
}

export function runPostCommitConversationMemorySideEffects(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest & { readonly sourceMessageId?: string },
  context: ConversationMemoryRuntimeContext | undefined,
  memory: ConversationMemoryResultWire,
  assistantText: string,
  correlationId: string,
): void {
  runPostCommitMemoryEffect(deps, correlationId, "chat.memory.answer-use", () => {
    recordConversationMemoryUse(deps, memory, assistantText, context);
  });
  if (context === undefined) return;
  runPostCommitMemoryEffect(deps, correlationId, "chat.memory.salience", () => {
    markCommittedTurnForLearning(deps, request, context, correlationId);
  });
}

// On the first turn of a freshly-created chat (still bearing the default title), adopt the user's
// message prefix as the title; otherwise just pin the selected model.
export function commitChatAfterTurn(
  deps: UiHandlerDeps,
  admittedChat: Chat,
  request: SendDesktopChatRequest,
  modelId: string,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): Chat {
  const current = deps.store.findChatById(request.chatId);
  if (current === undefined) throw new UiStoreError("NOT_FOUND", "Chat not found.", 404);
  // #4849: the model of the last answered turn starts the next new Chat, in every browser, unless the
  // person picked another one while this turn was running.
  rememberChatModelChoice(deps, modelId, correlationId, "turn", request.modelPicksAtSend);
  const update = chatUpdateAfterTurn(admittedChat, current, request, modelId);
  return update === undefined ? current : deps.store.updateChat(request.chatId, update);
}

function chatUpdateAfterTurn(
  admittedChat: Chat,
  current: Chat,
  request: SendDesktopChatRequest,
  modelId: string,
): { title?: string; selectedModel?: string } | undefined {
  const title =
    admittedChat.title === DEFAULT_CHAT_TITLE && current.title === DEFAULT_CHAT_TITLE
      ? request.content.slice(0, 60)
      : undefined;
  const selectedModel =
    request.turnModelOnly !== true &&
    current.selectedModel === admittedChat.selectedModel &&
    current.selectedModel !== modelId
      ? modelId
      : undefined;
  if (title === undefined && selectedModel === undefined) return undefined;
  return {
    ...(title === undefined ? {} : { title }),
    ...(selectedModel === undefined ? {} : { selectedModel }),
  };
}

// #152 — assemble the exact gateway prompt from the history snapshot captured synchronously after
// admission. Both buffered and streaming callers exclude the admitted user by stable message id and
// append the request exactly once, so concurrent non-turn writers cannot mutate the in-flight prompt.
export type GatewayTurnSnapshot = GatewayHistorySnapshot;

export function gatewayHistoryPrefix(snapshot: GatewayTurnSnapshot): readonly ChatMessage[] {
  return snapshot.history.filter(
    (message): boolean => message.id !== snapshot.currentUserMessageId,
  );
}

export function captureAdmittedSnapshot(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  admitted: AdmittedTurnHandle,
  signal: AbortSignal,
  correlationId?: string,
): GatewayTurnSnapshot {
  try {
    return captureGatewayTurnSnapshot(
      deps,
      { ...prepared.request, modelId: prepared.modelId },
      admitted.userMessage,
      correlationId,
    );
  } catch (error) {
    settleFailedChatPromptPreparation(deps, prepared, admitted, error, signal);
    throw error;
  }
}

export function captureGatewayTurnSnapshot(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  userMessage: ChatMessage,
  correlationId?: string,
  rehydrate = true,
): GatewayTurnSnapshot {
  const snapshot = captureChatHistoryWithCheckpoint({
    store: deps.store,
    evidenceStore: deps.evidenceStore,
    chatId: request.chatId,
    currentUserMessageId: userMessage.id,
    profile: currentContextProfileForModel(deps, request.modelId) ?? DEFAULT_CONTEXT_PROFILE,
    redactionSecrets: currentRedactionSecrets(deps),
    correlationId,
  });
  return snapshot.earlierCompaction === undefined || !rehydrate
    ? snapshot
    : {
        ...snapshot,
        rehydratedContext: rehydrateChatHistory(
          deps.store,
          request.chatId,
          request.content,
          new Set(snapshot.history.map((message) => message.id)),
          currentRedactionSecrets(deps),
          correlationId,
          deploymentContentPolicy(deps),
        ),
      };
}

function finalizeGatewayAssembly(
  selected: GatewayPromptAssembly | undefined,
  request: SendDesktopChatRequest,
  correlationId: string | undefined,
  deps: UiHandlerDeps,
  modelId: string | undefined,
  historyDocumentCandidates: number,
  memory: ConversationMemoryResultWire,
): MemoryPromptAssembly {
  if (selected === undefined) {
    throw new ContextOverflowError(
      "conversation prompt exceeds the effective input budget and cannot be assembled without overflow.",
    );
  }
  logChatContextSelection(
    correlationId,
    selected,
    request.attachments.filter((attachment) => attachment.kind === "image").length,
    historyDocumentCandidates,
    memory,
    request.documentContext.length,
  );
  if (selected.compaction !== undefined)
    persistRequiredChatContinuityCheckpoint(deps, {
      chatId: request.chatId,
      modelId,
      compaction: selected.compaction,
      correlationId,
    });
  // The answer's disclosure and use receipt start from what the assembled prompt carries.
  return {
    ...selected,
    memory: memoryAsAssembled(memory, selected),
    documentDeliveries: conversationDocumentDeliveries(request, selected),
  };
}

// The standing profile rides with the system prompt, ahead of a rehydrated continuity context, so
// the existing scaffold reserve and token accounting cover it (#4228).
function joinSystemContext(...parts: readonly (string | undefined)[]): string | undefined {
  const present = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return present.length === 0 ? undefined : present.join("\n\n");
}

function systemContextForTurn(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  memory: ConversationMemoryResultWire,
  snapshot: GatewayTurnSnapshot,
): string | undefined {
  const profileFacts = memory.context.profile?.entries.map((entry) => entry.text) ?? [];
  return joinSystemContext(
    gitHubPodReadRule(deps.chatGitHubUnavailableNotice),
    renderStandingProfileBlock(profileFacts),
    rememberNoticeForTurn(deps, request),
    snapshot.rehydratedContext,
  );
}

type MemoryPromptAssembly = GatewayPromptAssembly & {
  readonly memory: ConversationMemoryResultWire;
  readonly documentDeliveries: readonly ConversationDocumentDeliveryWire[];
};

function conversationDocumentDeliveries(
  request: SendDesktopChatRequest,
  selected: GatewayPromptAssembly,
): readonly ConversationDocumentDeliveryWire[] {
  const delivered = new Set(selected.deliveredDocumentIndexes);
  return request.documentContext.map((document, index) => ({
    id: document.id,
    displayName: document.displayName,
    truncated: document.truncated,
    status: delivered.has(index) ? "delivered" : "omitted",
  }));
}

/** The receipts of one answered turn: what the model was given, never what was only submitted. */
export function turnDeliveryReceipts(
  request: SendDesktopChatRequest,
  documentDeliveries: readonly ConversationDocumentDeliveryWire[],
): Pick<DesktopChatSendResponse, "attachmentDeliveries" | "documentDeliveries"> {
  const images = conversationImageDeliveries(request);
  return {
    ...(images.length === 0 ? {} : { attachmentDeliveries: images }),
    ...(documentDeliveries.length === 0 ? {} : { documentDeliveries }),
  };
}

export function buildGatewayAssembly(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  preparedMemory: ConversationMemoryResultWire,
  modelId: string | undefined,
  snapshot: GatewayTurnSnapshot,
  correlationId?: string,
): MemoryPromptAssembly {
  const memory = memoryForPromptAssembly(deps, preparedMemory, correlationId);
  const currentUser = snapshot.history.find(
    (message) => message.id === snapshot.currentUserMessageId,
  );
  if (currentUser === undefined)
    throw new UiStoreError("INTERNAL", "Admitted chat turn is missing from its history.", 500);
  const historyPrefix = gatewayHistoryPrefix(snapshot);
  const selected = selectGatewayPromptAssembly({
    protectedSkill: deps.store.markdownSkills.forTurn(snapshot.currentUserMessageId),
    proactiveCompaction: true,
    historyPrefix,
    historyTurnCount: usableGatewayMessages(historyPrefix).length,
    request: {
      content: request.content,
      discussionMode: request.discussionMode,
      imageCount: request.attachments.filter((attachment) => attachment.kind === "image").length,
      // A retry or regeneration can promote a stored user message to the request slot.
      toolExchanges: priorTurnExchanges(currentUser.toolTranscript?.exchanges),
    },
    profile: currentContextProfileForModel(deps, modelId) ?? DEFAULT_CONTEXT_PROFILE,
    memoryEntries: memory.context.memories,
    compactionContextText: buildChatCompactionContextText(
      deps.evidenceStore,
      request.chatId,
      snapshot.historyRevision,
      correlationId,
    ),
    continuityContextText: systemContextForTurn(deps, request, memory, snapshot),
    earlierCompaction: snapshot.earlierCompaction,
    documentContext: request.documentContext,
    redactionSecrets: currentRedactionSecrets(deps),
    contentRedaction: deploymentContentPolicy(deps),
  });
  return finalizeGatewayAssembly(
    stampGatewayCompaction(selected, deps, modelId, snapshot),
    request,
    correlationId,
    deps,
    modelId,
    historyPrefix.reduce((count, message) => count + (message.documentContext?.length ?? 0), 0),
    memory,
  );
}

function stampGatewayCompaction(
  selected: GatewayPromptAssembly | undefined,
  deps: UiHandlerDeps,
  modelId: string | undefined,
  snapshot: GatewayTurnSnapshot,
): GatewayPromptAssembly | undefined {
  if (selected === undefined) return undefined;
  const profile = currentContextProfileForModel(deps, modelId) ?? DEFAULT_CONTEXT_PROFILE;
  return {
    ...selected,
    compaction: stampHistoryRevision(
      selected.compaction,
      snapshot.historyRevision ?? 0,
      profile.maxInputTokens,
      profile.effectiveInputBudget,
    ),
  };
}

// ADR-0173 D5 g9 — the INPUT shape of a chat turn, never its content: how many messages the
// assembled prompt carries (split by role) and how many image attachments rode along (count +
// bytes). Logged once, at the point the assembled prompt and the parsed attachments are both
// already in hand, so an agent reconstructing a defect from the activity log can tell "a
// 40-message context with two images" from "a bare one-line question" without ever seeing a
// token of either. Deliberately NOT the speculative JSON shape-skeleton feature (positional
// locator tuples over the request/response bodies) — that stays a documented forward guardrail,
// not built here (final-design.md Decisions Log D14).
const CHAT_TURN_ROLES = ["system", "user", "assistant", "tool"] as const;
type ChatTurnRole = (typeof CHAT_TURN_ROLES)[number];
const CHAT_TURN_ROLE_SET: ReadonlySet<string> = new Set(CHAT_TURN_ROLES);

export interface ChatTurnShapeFields {
  readonly messageCount: number;
  readonly systemCount: number;
  readonly userCount: number;
  readonly assistantCount: number;
  readonly toolCount: number;
  readonly imageAttachmentCount: number;
  readonly imageAttachmentBytes: number;
}

// Exported so its co-located test derives its expectations by calling this exact production
// formula (AGENTS.md §7) rather than restating the counting logic as a second copy that could
// drift from it.
export function chatTurnShapeFields(
  messages: readonly { readonly role: string }[],
  attachments: readonly ConversationAttachment[],
): ChatTurnShapeFields {
  const roleCounts: Record<ChatTurnRole, number> = { system: 0, user: 0, assistant: 0, tool: 0 };
  for (const message of messages) {
    if (CHAT_TURN_ROLE_SET.has(message.role)) {
      roleCounts[message.role as ChatTurnRole] += 1;
    }
  }
  let imageAttachmentCount = 0;
  let imageAttachmentBytes = 0;
  for (const attachment of attachments) {
    if (attachment.kind === "image") {
      imageAttachmentCount += 1;
      imageAttachmentBytes += attachment.sizeBytes;
    }
  }
  return {
    messageCount: messages.length,
    systemCount: roleCounts.system,
    userCount: roleCounts.user,
    assistantCount: roleCounts.assistant,
    toolCount: roleCounts.tool,
    imageAttachmentCount,
    imageAttachmentBytes,
  };
}

function logChatTurnStarted(
  correlationId: string | undefined,
  messages: readonly { readonly role: string }[],
  attachments: readonly ConversationAttachment[],
): void {
  logChatTurnStartedEvent(correlationId, chatTurnShapeFields(messages, attachments));
}

export interface ChatCompactionTurn {
  readonly compaction: ConversationCompactionOutcome["compaction"];
  readonly request: SendDesktopChatRequest;
  readonly modelId: string;
  readonly messageCount: number;
  readonly startedAt: number;
  readonly historyPrefix: readonly ChatMessage[];
  // ADR-0173 D5 g25 — the request's correlation id, carried through so a scheduled-enrichment
  // failure (logged well after the response left, from inside a detached setImmediate) still
  // joins back to the request that triggered it instead of standing alone in the activity log.
  readonly correlationId: string | undefined;
}

// ADR-0057 D3: best-effort persist of the turn's compaction record AFTER the response completes.
// finishedAt is captured here (post-turn). Shared by the buffered and streaming send paths so the
// runId + timing are identical. Never throws into the send path (persistChatCompactionEvidence is
// fully guarded and a no-op on the fast path).
export function recordChatCompaction(deps: UiHandlerDeps, turn: ChatCompactionTurn): void {
  const input = {
    compaction: turn.compaction,
    chatId: turn.request.chatId,
    modelId: turn.modelId,
    messageCount: turn.messageCount,
    startedAt: turn.startedAt,
    finishedAt: Date.now(),
    correlationId: turn.correlationId,
  } satisfies ChatCompactionEvidenceInput;
  persistChatCompactionEvidence(deps, input);
  scheduleCompactionModelSummary(deps, input, turn.historyPrefix, turn.correlationId);
}

function scheduleCompactionModelSummary(
  deps: UiHandlerDeps,
  input: ChatCompactionEvidenceInput,
  historyPrefix: readonly ChatMessage[],
  correlationId: string | undefined,
): void {
  if (input.compaction === undefined) return;
  const revision = input.compaction.conversationCoverage?.historyRevision;
  const slot = claimChatSummarySlot(input.chatId, revision);
  if (typeof slot === "string") {
    logSkippedCompactionSummary(deps, correlationId, `summary-${slot}`);
    return;
  }
  const handle = setImmediate(() => {
    void enrichChatCompactionWithModelSummary(deps, {
      ...input,
      historyPrefix,
      correlationId,
      signal: slot.signal,
    })
      .catch((error: unknown) => {
        logCompactionSummaryFailure(deps, correlationId, error);
      })
      .finally(slot.release);
  });
  handle.unref();
}

function logSkippedCompactionSummary(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  code: "summary-running" | "summary-full",
): void {
  emitServerDiagnostic(deps.diagnostics, {
    timestamp: new Date().toISOString(),
    correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
    operation: "chat.compaction.summary.scheduled",
    source: "chat.compaction.model-summary",
    errorClass: "SummarySkipped",
    message: "server-operation-failed",
    code,
  });
}

// Replaces a bare `console.warn` (ADR-0173 D5 g25): the scheduled enrichment runs detached from
// the request/response cycle, so its own internal try/catch (`enrichChatCompactionWithModelSummary`)
// already routes the ordinary failure paths to a diagnostic — this outer catch only fires for a
// failure that escapes THAT guard, and must not go back to being invisible.
function logCompactionSummaryFailure(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  error: unknown,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "chat.compaction.summary.scheduled",
      source: "chat.compaction.model-summary",
      error,
      redact: (message) => String(deps.redactor(message)),
    }),
  );
}

function buildRegenerateGatewayAssembly(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  memory: ConversationMemoryResultWire,
  modelId: string,
  historyBeforeAssistant: readonly ChatMessage[],
  correlationId: string | undefined,
): MemoryPromptAssembly {
  const user = [...historyBeforeAssistant].reverse().find((message) => message.role === "user");
  if (user === undefined)
    throw new UiStoreError("INTERNAL", "Regeneration user turn is missing.", 500);
  const snapshot = captureGatewayTurnSnapshot(
    deps,
    { ...request, content: user.content, modelId },
    user,
    correlationId,
  );
  const currentIndex = snapshot.history.findIndex((message) => message.id === user.id);
  return buildGatewayAssembly(
    deps,
    request,
    memory,
    modelId,
    {
      ...snapshot,
      history: snapshot.history.slice(0, currentIndex + 1),
    },
    correlationId,
  );
}

function latestRegenerableTurn(
  messages: readonly ChatMessage[],
  assistantMessageId: string,
):
  | {
      readonly assistant: ChatMessage;
      readonly user: ChatMessage;
      readonly beforeAssistant: readonly ChatMessage[];
    }
  | RouteResult {
  const targetIndex = messages.findIndex((message) => message.id === assistantMessageId);
  const assistant = messages[targetIndex];
  if (assistant?.role !== "assistant") {
    return { status: 404, body: errorBody("NOT_FOUND", "Assistant message not found.") };
  }
  if (assistant.groundedAnswer !== undefined) return groundedRegenerateResult();
  const conversational = messages.filter(
    (message) => message.role === "user" || message.role === "assistant",
  );
  if (conversational.at(-1)?.id !== assistant.id) {
    return {
      status: 409,
      body: errorBody("NOT_APPLIABLE", "Only the latest assistant response can be regenerated."),
    };
  }
  const previousUser = messages
    .slice(0, targetIndex)
    .reverse()
    .find((message) => message.role === "user");
  if (previousUser === undefined) {
    return {
      status: 409,
      body: errorBody("NOT_APPLIABLE", "Assistant response has no user turn to regenerate."),
    };
  }
  return { assistant, user: previousUser, beforeAssistant: messages.slice(0, targetIndex) };
}

function groundedRegenerateResult(): RouteResult {
  return {
    status: 409,
    body: errorBody("NOT_APPLIABLE", "Grounded answers cannot be regenerated from plain chat."),
  };
}

// The question is answered again as it was asked: with its documents and images (FU-1219-14.1).
function regenerateTurnRequest(
  deps: UiHandlerDeps,
  request: RegenerateDesktopChatRequest,
  turn: { readonly user: ChatMessage },
): SendDesktopChatRequest {
  return {
    chatId: request.chatId,
    projectPath: request.projectPath,
    content: turn.user.content,
    modelId: request.modelId,
    turnModelOnly: request.turnModelOnly,
    documentContext: turn.user.documentContext ?? [],
    ...regeneratedTurnAttachments(deps, turn.user.id, request.attachmentAuthority),
    modelPicksAtSend: request.modelPicksAtSend,
    memory: request.memory,
    discussionMode: undefined,
  };
}

function requestSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

type BufferedModelPort = NonNullable<ReturnType<UiHandlerDeps["modelPortFactory"]>>;

function bufferedModelAtProviderBoundary(
  deps: UiHandlerDeps,
  modelId: string,
  executionAdmission: DesktopChatExecutionAdmission,
  correlationId: string | undefined,
  operation: "chat.send.rejected" | "chat.regeneration.rejected" = "chat.send.rejected",
  browserRoute: ChatTurnOperation = operation === "chat.send.rejected"
    ? "POST /api/desktop/chat"
    : "POST /api/desktop/chat/regenerate",
): BufferedModelPort | RouteResult {
  // The last check before a provider call: a turn whose browser session ended while it prepared
  // never reaches the provider (ADR-0141, #4673).
  if (deps.chatTurnBrowserSessionEnded?.() === true) {
    return chatTurnBrowserSessionRefusal(deps, correlationId, browserRoute);
  }
  const invalidProviderBoundary = validateDesktopChatProviderBoundary(
    modelId,
    executionAdmission,
    deps,
  );
  if (invalidProviderBoundary !== undefined) {
    logChatRejection(
      operation,
      correlationId,
      modelId,
      deps,
      invalidProviderBoundary.status,
      desktopChatProviderBoundaryRejectionReason(modelId, executionAdmission, deps),
    );
    return invalidProviderBoundary;
  }
  const model = deps.modelPortFactory(modelId);
  if (model === undefined)
    return { status: 400, body: errorBody("NO_MODEL", "No model provider is configured.") };
  // Every physical attempt, a gateway transport retry included, checks the session again; the
  // outage window lets the turn ride out a gateway outage instead of failing it.
  return withChatTurnBrowserSessionAttempts(
    withChatOutageWindow(withChatContentPolicy(deps, model)),
    deps,
    () => {
      throw new ChatTurnSessionEndedRejection(
        chatTurnBrowserSessionRefusal(deps, correlationId, browserRoute),
      );
    },
  );
}

function desktopSkillCompactionReserve(
  deps: UiHandlerDeps,
  modelId: string,
  messageId: string | undefined,
): number {
  const skill = messageId === undefined ? undefined : deps.store.markdownSkills.forTurn(messageId);
  return markdownSkillCompactionReserve(
    skill,
    currentContextProfileForModel(deps, modelId) ?? DEFAULT_CONTEXT_PROFILE,
    conversationSystemPrompt(deploymentContentPolicy(deps)),
  );
}

interface DesktopChatPromptPreparation {
  readonly operation?: "chat.send.rejected" | "chat.regeneration.rejected";
  readonly userMessageId?: string;
  /** The route a refused summary call is recorded under; the operation's route by default. */
  readonly browserRoute?: ChatTurnOperation;
}

// The model a prompt-compaction summary goes to: the same provider boundary, session and skill
// checks as the turn's own call.
function summaryModel(
  deps: UiHandlerDeps,
  modelId: string,
  admission: DesktopChatExecutionAdmission,
  correlationId: string | undefined,
  options: DesktopChatPromptPreparation,
): BufferedModelPort {
  const model = bufferedModelAtProviderBoundary(
    deps,
    modelId,
    admission,
    correlationId,
    options.operation,
    options.browserRoute,
  );
  if (isRouteResult(model)) {
    throw model.status === 401
      ? new ChatTurnSessionEndedRejection(model)
      : new ChatPromptPreparationRejection(model);
  }
  return withMarkdownSkillAdmission(
    model,
    deps.store.markdownSkills,
    options.userMessageId,
    deps.markdownSkillAuthority,
  );
}

export async function prepareDesktopChatPrompt(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  modelId: string,
  admission: DesktopChatExecutionAdmission,
  signal: AbortSignal,
  correlationId: string | undefined,
  options: DesktopChatPromptPreparation = {},
): Promise<SendDesktopChatRequest> {
  const operation = options.operation ?? "chat.send.rejected";
  const content = await compactCurrentChatPrompt({
    protectedInstructionTokens: desktopSkillCompactionReserve(deps, modelId, options.userMessageId),
    content: request.content,
    modelId,
    profile: currentContextProfileForModel(deps, modelId) ?? DEFAULT_CONTEXT_PROFILE,
    signal,
    correlationId,
    redact: (value) => String(currentContentRedactor(deps)(value)),
    call: (summaryRequest, summarySignal) =>
      summaryModel(deps, modelId, admission, correlationId, { ...options, operation }).call(
        summaryRequest,
        summarySignal,
      ),
  });
  signal.throwIfAborted();
  const invalid = validateDesktopChatProviderBoundary(modelId, admission, deps);
  if (invalid !== undefined) {
    logChatRejection(
      operation,
      correlationId,
      modelId,
      deps,
      invalid.status,
      desktopChatProviderBoundaryRejectionReason(modelId, admission, deps),
    );
    throw new ChatPromptPreparationRejection(invalid);
  }
  return content === request.content ? request : { ...request, content };
}

function bufferedTurnCancellationResult(
  deps: UiHandlerDeps,
  prepared: Pick<PreparedDesktopChatSend, "request" | "chat">,
  signal: AbortSignal,
  preProviderAdmitted?: AdmittedTurnHandle,
): RouteResult | undefined {
  if (!requestSignalAborted(signal)) return undefined;
  // Before any provider output the settle may still discard a legacy row; after the
  // provider ran, history keeps the user message and only the ledger settles.
  if (preProviderAdmitted !== undefined) {
    settleRejectedDesktopChatTurn(deps, prepared, preProviderAdmitted, "cancelled");
  } else {
    failDesktopChatTurn(deps, prepared.request, "cancelled");
  }
  return requestCancelledResult();
}

// Buffered mirror of the streaming memory guard: the turn is already admitted, so a memory
// failure must settle it — and for a legacy request settling means discarding the
// just-admitted user row, because nothing was sent to a provider yet.
async function resolveBufferedMemory(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  admitted: AdmittedTurnHandle,
  abortSignal: AbortSignal,
  correlationId: string | undefined,
): Promise<ConversationMemoryResultWire | RouteResult> {
  const { request, memoryContext } = prepared;
  let memory: ConversationMemoryResultWire;
  try {
    memory =
      memoryContext === undefined
        ? emptyMemoryResult(false)
        : await buildMemoryResult(request, deps, memoryContext, abortSignal);
  } catch (error) {
    const cancelled = requestSignalAborted(abortSignal);
    settleRejectedDesktopChatTurn(deps, prepared, admitted, cancelled ? "cancelled" : "failed");
    return cancelled
      ? requestCancelledResult()
      : desktopChatErrorResult(error, deps, correlationId);
  }
  // Cancellation that lands during retrieval must be settled HERE, before assembly and the
  // provider call — this is still pre-provider, so a legacy row is discarded rather than
  // left behind by the ledger no-op.
  return bufferedTurnCancellationResult(deps, prepared, abortSignal, admitted) ?? memory;
}

function admitBufferedModelTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  correlationId: string | undefined,
):
  | {
      readonly admitted: AdmittedTurnHandle;
      readonly executionAdmission: DesktopChatExecutionAdmission;
    }
  | RouteResult {
  const { request, chat, modelId } = prepared;
  const legacyAdmission =
    request.clientTurnId === undefined
      ? captureDesktopChatExecutionAdmission(request, chat, modelId, deps, {
          operation: "chat.send.rejected",
          correlationId,
        })
      : undefined;
  if (isRouteResult(legacyAdmission)) return legacyAdmission;
  // Probe the provider for EVERY legacy request while nothing is persisted yet: a NO_MODEL
  // rejection after admission cannot settle the turn (failDesktopChatTurn is a no-op without
  // a clientTurnId) and would orphan the user message — the pre-#3182 invariant. The
  // clientTurnId path keeps resolving after the memory await for provider freshness.
  if (legacyAdmission !== undefined) {
    const probe = bufferedModelAtProviderBoundary(deps, modelId, legacyAdmission, correlationId);
    if (isRouteResult(probe)) return probe;
  }
  const admission = admitDesktopChatTurn(deps, prepared, correlationId);
  if (admission.kind === "replay") return { status: 200, body: admission.response };
  if (admission.kind === "rejected") return admission.result;
  const executionAdmission =
    legacyAdmission ??
    captureDesktopChatExecutionAdmission(request, chat, modelId, deps, {
      operation: "chat.send.rejected",
      correlationId,
    });
  if (isRouteResult(executionAdmission)) {
    settleRejectedDesktopChatTurn(deps, prepared, admission);
    return executionAdmission;
  }
  return { admitted: admission, executionAdmission };
}

async function persistModelChatTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  abortSignal: AbortSignal,
  correlationId: string | undefined,
  httpRequest: IncomingMessage,
  onAdmitted: (message: ChatMessage) => void,
): Promise<RouteResult> {
  const { request } = prepared;
  // ADR-0057 D3: pin the pre-user-message count BEFORE createUserMessage stores the turn, so the
  // compaction-evidence runId is collision-free and matches the streaming path's lifecycle moment.
  const messageCountBeforeTurn = deps.store.countMessages(request.chatId);
  const startedAt = Date.now();
  let releaseSession = (): void => undefined;
  try {
    return await executeBufferedModelTurn(
      deps,
      prepared,
      abortSignal,
      messageCountBeforeTurn,
      startedAt,
      correlationId,
      {
        onAdmitted: (message): void => {
          onAdmitted(message);
          releaseSession = beginAppSessionOperation(deps, httpRequest, abortSignal, {
            correlationId,
            surface: "desktop-chat",
          });
        },
        ended: () =>
          chatTurnBrowserSessionEnded(httpRequest, deps, correlationId, "POST /api/desktop/chat"),
      },
    );
  } catch (error) {
    // A session-ended refusal was settled as cancelled where it happened (#4673).
    if (error instanceof ChatTurnSessionEndedRejection) return error.result;
    const cancelled = requestSignalAborted(abortSignal);
    failDesktopChatTurn(deps, request, cancelled ? "cancelled" : "failed");
    return cancelled
      ? requestCancelledResult()
      : desktopChatErrorResult(error, deps, correlationId);
  } finally {
    releaseSession();
  }
}

function buildBufferedGatewayAssembly(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  memory: ConversationMemoryResultWire,
  modelId: string,
  gatewayTurn: GatewayTurnSnapshot,
  correlationId: string | undefined,
): MemoryPromptAssembly {
  const baseAssembly = buildGatewayAssembly(
    deps,
    request,
    memory,
    modelId,
    gatewayTurn,
    correlationId,
  );
  // Logged from the base assembly, BEFORE image content parts are spliced in: image delivery can
  // still fail its own (unrelated) authority/session check below, and this shape evidence must
  // exist either way. Splicing only augments the final message's contentParts, never message
  // count or role — so the counted shape is identical from either assembly.
  logChatTurnStarted(correlationId, baseAssembly.messages, request.attachments);
  return assemblyWithConversationImages(deps, request, modelId, baseAssembly, correlationId);
}

// The per-attempt inputs of one buffered assembly: the turn's abort signal and correlation, and the
// context-window attempt that decides whether a failure is retried with the adopted window.
interface BufferedAssemblyAttempt {
  readonly toolTurn?: ChatToolTurnPort | undefined;
  readonly signal: AbortSignal;
  readonly correlationId: string | undefined;
  readonly attempt: ContextWindowAttempt;
  readonly observeAssembly?: ((assembly: MemoryPromptAssembly) => void) | undefined;
}

async function prepareBufferedGatewayAssembly(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  memory: ConversationMemoryResultWire,
  admission: {
    readonly admitted: AdmittedTurnHandle;
    readonly executionAdmission: DesktopChatExecutionAdmission;
  },
  gatewayTurn: GatewayTurnSnapshot,
  run: BufferedAssemblyAttempt,
): Promise<MemoryPromptAssembly> {
  const { request, modelId } = prepared;
  const { admitted, executionAdmission } = admission;
  const { signal, correlationId, attempt } = run;
  try {
    const executionRequest = await prepareDesktopChatPrompt(
      deps,
      request,
      modelId,
      executionAdmission,
      signal,
      correlationId,
      { userMessageId: gatewayTurn.currentUserMessageId },
    );
    return buildBufferedGatewayAssembly(
      deps,
      executionRequest,
      memory,
      modelId,
      gatewayTurn,
      correlationId,
    );
  } catch (error) {
    // A summary call that taught Keiko the model's real window is retried with the whole turn:
    // the admitted turn stays open for it.
    if (!attempt.retryFollows(error)) {
      settleFailedChatPromptPreparation(deps, prepared, admitted, error, signal);
    }
    throw error;
  }
}

function callPreparedAssembly(
  deps: UiHandlerDeps,
  model: BufferedModelPort,
  modelId: string,
  assembly: MemoryPromptAssembly,
  run: BufferedAssemblyAttempt,
  chatId: string,
): Promise<NormalizedResponse> {
  const { signal, correlationId, toolTurn, attempt } = run;
  const request = protectMemoryPromptRequest(deps, assembly.memory, {
    modelId,
    messages: assembly.messages,
    ...gatewayAssemblyOutputAllocation(assembly),
    stream: false,
    logContext: { correlationId },
    reasoningScope: `chat:${chatId}`,
  });
  return toolTurn === undefined
    ? model.call(request, signal)
    : toolTurn.call(model, request, signal, undefined, attempt.retryFollows);
}

// A provider boundary refused for an ended browser session settles the turn as cancelled, like the
// earlier session checks; any other boundary refusal settles it as failed.
function settleProviderBoundaryRejection(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  admitted: AdmittedTurnHandle,
  refusal: RouteResult,
): void {
  if (refusal.status === 401) settleBrowserSessionEndedTurn(deps, prepared, admitted);
  else settleRejectedDesktopChatTurn(deps, prepared, admitted, "failed");
}

/** One Chat request's dependencies, bound to its paired browser session (#4673). */
// A buffered Chat turn's deps: its skill authority and model status (bufferedChatRequestDeps),
// bound to the browser session that sent it.
function chatTurnRequestDeps(requestDeps: UiHandlerDeps, ctx: RouteContext): UiHandlerDeps {
  return withChatTurnBrowserSession(bufferedChatRequestDeps(ctx, requestDeps), ctx.req);
}

// One assembled attempt: plans the prompt from the CURRENT context profile, re-checks the provider
// boundary and calls the model. Re-run as a whole when the provider taught Keiko its real window.
async function assembleAndCallBuffered(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  memory: ConversationMemoryResultWire,
  admission: {
    readonly admitted: AdmittedTurnHandle;
    readonly executionAdmission: DesktopChatExecutionAdmission;
  },
  snapshot: GatewayTurnSnapshot,
  run: BufferedAssemblyAttempt,
): Promise<{ assembly: MemoryPromptAssembly; response: NormalizedResponse } | RouteResult> {
  const { modelId } = prepared;
  const { correlationId } = run;
  const assembly = await prepareBufferedGatewayAssembly(
    deps,
    prepared,
    memory,
    admission,
    snapshot,
    run,
  );
  run.observeAssembly?.(assembly);
  const model = bufferedModelAtProviderBoundary(
    deps,
    modelId,
    admission.executionAdmission,
    correlationId,
  );
  if (isRouteResult(model)) {
    settleProviderBoundaryRejection(deps, prepared, admission.admitted, model);
    return model;
  }
  return callGuardedAssembly(deps, model, prepared, admission.admitted, snapshot, assembly, run);
}

// The turn's model call behind its skill admission; an attempt refused for an ended browser session
// is settled here, every other failure goes to the turn's own failure path.
async function callGuardedAssembly(
  deps: UiHandlerDeps,
  model: BufferedModelPort,
  prepared: PreparedDesktopChatSend,
  admitted: AdmittedTurnHandle,
  snapshot: GatewayTurnSnapshot,
  assembly: MemoryPromptAssembly,
  run: BufferedAssemblyAttempt,
): Promise<{ assembly: MemoryPromptAssembly; response: NormalizedResponse } | RouteResult> {
  const guarded = withMarkdownSkillAdmission(
    model,
    deps.store.markdownSkills,
    snapshot.currentUserMessageId,
    deps.markdownSkillAuthority,
  );
  try {
    const response = await callPreparedAssembly(
      deps,
      guarded,
      prepared.modelId,
      assembly,
      run,
      prepared.chat.id,
    );
    return { assembly, response };
  } catch (error) {
    // A provider attempt refused for an ended browser session settles the turn through the session
    // settlement; any other failure is rethrown to the turn's own failure path.
    if (!(error instanceof ChatTurnSessionEndedRejection)) throw error;
    settleBrowserSessionEndedTurn(deps, prepared, admitted);
    return error.result;
  }
}

async function prepareBufferedToolTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  admitted: AdmittedTurnHandle,
  signal: AbortSignal,
  correlationId: string | undefined,
): ReturnType<typeof prepareScopedChatToolTurn> {
  try {
    return await prepareScopedChatToolTurn(
      deps,
      prepared.modelId,
      admitted.userMessage,
      signal,
      correlationId,
      prepared.request,
    );
  } catch (error) {
    settleFailedChatPromptPreparation(deps, prepared, admitted, error, signal);
    throw error;
  }
}

/** The browser session a buffered turn runs on: its admission hook and its liveness re-check. */
interface BufferedTurnSession {
  readonly onAdmitted: (message: ChatMessage) => void;
  readonly ended: () => RouteResult | undefined;
}

// The browser session is re-checked after the turn's asynchronous preparation: a session that ended
// meanwhile never dispatches, and its admitted turn settles as cancelled (#4673).
function refuseEndedBufferedTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  admitted: AdmittedTurnHandle,
  sessionEnded: () => RouteResult | undefined,
): RouteResult | undefined {
  const ended = sessionEnded();
  if (ended !== undefined) settleRejectedDesktopChatTurn(deps, prepared, admitted, "cancelled");
  return ended;
}

async function executeBufferedModelTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  abortSignal: AbortSignal,
  messageCountBeforeTurn: number,
  startedAt: number,
  correlationId: string | undefined,
  session: BufferedTurnSession,
): Promise<RouteResult> {
  const outcome = admitBufferedModelTurn(deps, prepared, correlationId);
  if (isRouteResult(outcome)) return outcome;
  session.onAdmitted(outcome.admitted.userMessage);
  const { admitted } = outcome;
  const { toolTurn, deps: turnDeps } = await prepareBufferedToolTurn(
    deps,
    prepared,
    admitted,
    abortSignal,
    correlationId,
  );
  const snapshot = captureAdmittedSnapshot(
    turnDeps,
    prepared,
    admitted,
    abortSignal,
    correlationId,
  );
  const memory = await resolveBufferedMemory(
    turnDeps,
    prepared,
    admitted,
    abortSignal,
    correlationId,
  );
  if (isRouteResult(memory)) return memory;
  const endedBeforeDispatch = refuseEndedBufferedTurn(deps, prepared, admitted, session.ended);
  if (endedBeforeDispatch !== undefined) return endedBeforeDispatch;
  return executePreparedBufferedModelTurn(turnDeps, prepared, outcome, {
    memory,
    snapshot,
    toolTurn,
    abortSignal,
    messageCountBeforeTurn,
    startedAt,
    correlationId,
  });
}

interface PreparedBufferedRun {
  readonly memory: ConversationMemoryResultWire;
  readonly snapshot: GatewayTurnSnapshot;
  readonly toolTurn: ChatToolTurnPort | undefined;
  readonly abortSignal: AbortSignal;
  readonly messageCountBeforeTurn: number;
  readonly startedAt: number;
  readonly correlationId: string | undefined;
}
async function executePreparedBufferedModelTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  outcome: {
    readonly admitted: AdmittedTurnHandle;
    readonly executionAdmission: DesktopChatExecutionAdmission;
  },
  run: PreparedBufferedRun,
): Promise<RouteResult> {
  const called = await callBufferedWithinWindow(deps, prepared, outcome, run);
  if (isRouteResult(called)) return called;
  const { assembly, response } = called;
  const cancelledAfterCall = bufferedTurnCancellationResult(deps, prepared, run.abortSignal);
  if (cancelledAfterCall !== undefined) return cancelledAfterCall;
  return finalizeAndRecordBufferedTurn(
    deps,
    prepared,
    memoryAsDelivered(deps, assembly.memory),
    {
      userMessage: outcome.admitted.userMessage,
      response,
      documentDeliveries: assembly.documentDeliveries,
    },
    run.abortSignal,
    {
      assembly,
      messageCount: run.messageCountBeforeTurn,
      startedAt: run.startedAt,
      historyPrefix: gatewayHistoryPrefix(run.snapshot),
      correlationId: run.correlationId,
    },
  );
}

function callBufferedWithinWindow(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  outcome: {
    readonly admitted: AdmittedTurnHandle;
    readonly executionAdmission: DesktopChatExecutionAdmission;
  },
  run: PreparedBufferedRun,
): Promise<{ assembly: MemoryPromptAssembly; response: NormalizedResponse } | RouteResult> {
  let retainedAssembly: MemoryPromptAssembly | undefined;
  return withAdoptedContextWindowRetry(
    deps,
    {
      modelId: prepared.modelId,
      surface: "chat-buffered",
      correlationId: run.correlationId,
      settleRetryFailure: (error, originalFailure) => {
        if (retainedAssembly === undefined) return undefined;
        const response = run.toolTurn?.settleRetryFailure(
          error,
          originalFailure,
          prepared.modelId,
          run.abortSignal,
        );
        return response === undefined ? undefined : { assembly: retainedAssembly, response };
      },
    },
    (attempt) =>
      assembleAndCallBuffered(deps, prepared, run.memory, outcome, run.snapshot, {
        signal: run.abortSignal,
        correlationId: run.correlationId,
        attempt,
        toolTurn: run.toolTurn,
        observeAssembly: (assembly) => {
          if (!attempt.retrying) retainedAssembly = assembly;
        },
      }),
  );
}

type BufferedTurnContext = PreparedDesktopChatSend;

type ChatCompletion = Pick<NormalizedResponse, "content" | "finishReason"> &
  Partial<Pick<NormalizedResponse, "usage">>;

interface BufferedTurnResult {
  readonly userMessage: ChatMessage;
  readonly response: ChatCompletion;
  readonly documentDeliveries?: readonly ConversationDocumentDeliveryWire[];
}

export interface KeptChatAnswer {
  readonly content: string;
  /** Set when the text is stored unfinished, which its turn then records. */
  readonly cut: ChatCutAnswerReason | undefined;
}

/** What of a model answer may enter Chat history and response versions, and as what. */
export function keptChatAnswer(
  deps: UiHandlerDeps,
  response: ChatCompletion,
  modelId: string,
): KeptChatAnswer {
  const cut = assistantAnswerCut(response, modelId);
  // A cut can split a character: the store keeps the lone half as U+FFFD, so the answer is that
  // text from here on, or a stored version would not match its own row.
  const redacted = currentContentRedactor(deps)(response.content) as string;
  const content = redacted.replace(/\p{Cs}/gu, "\uFFFD");
  assertUsableAssistantContent(content, modelId);
  return { content, cut };
}

/**
 * Stored BEFORE the answer: a cut answer that could not be marked is never committed, and a record
 * whose answer never follows only matters if that very text is written after all.
 */
export function markCutAnswer(
  deps: UiHandlerDeps,
  userMessageId: string,
  answer: KeptChatAnswer,
  correlationId: string,
): void {
  const fingerprint = chatCutAnswerFingerprint(answer.content);
  if (answer.cut === undefined) {
    withdrawCutRecord(deps, userMessageId, fingerprint, correlationId);
    return;
  }
  deps.store.updateChatToolTranscript(
    userMessageId,
    { kind: "answer-cut", cut: { reason: answer.cut, answer: fingerprint } },
    correlationId,
  );
}

// A regeneration can finish the very text an earlier version was cut at.
function withdrawCutRecord(
  deps: UiHandlerDeps,
  userMessageId: string,
  fingerprint: string,
  correlationId: string,
): void {
  const records = deps.store.findMessageById(userMessageId)?.toolTranscript?.cutAnswers;
  if (records?.some((entry) => entry.answer === fingerprint) !== true) return;
  deps.store.updateChatToolTranscript(
    userMessageId,
    { kind: "answer-whole", answer: fingerprint },
    correlationId,
  );
}

interface BufferedCompactionContext {
  readonly assembly: ReturnType<typeof buildGatewayAssembly>;
  readonly messageCount: number;
  readonly startedAt: number;
  readonly historyPrefix: readonly ChatMessage[];
  readonly correlationId: string | undefined;
}

async function finalizeAndRecordBufferedTurn(
  deps: UiHandlerDeps,
  turn: BufferedTurnContext,
  memory: ConversationMemoryResultWire,
  result: BufferedTurnResult,
  abortSignal: AbortSignal,
  compaction: BufferedCompactionContext,
): Promise<RouteResult> {
  const finalized = await finalizeBufferedTurn(
    deps,
    turn,
    memory,
    result,
    abortSignal,
    compaction.correlationId,
  );
  if (finalized.status === 200) {
    recordChatCompaction(deps, {
      compaction: compaction.assembly.compaction,
      request: turn.request,
      modelId: turn.modelId,
      messageCount: compaction.messageCount,
      startedAt: compaction.startedAt,
      historyPrefix: compaction.historyPrefix,
      correlationId: compaction.correlationId,
    });
  }
  return finalized;
}

type BufferedTurnCommit = Pick<BufferedTurnResult, "userMessage" | "documentDeliveries"> & {
  readonly response: Pick<NormalizedResponse, "content"> & {
    readonly usage?: NormalizedResponse["usage"];
  };
};

function commitBufferedTurn(
  deps: UiHandlerDeps,
  turn: BufferedTurnContext,
  memory: ConversationMemoryResultWire,
  result: BufferedTurnCommit,
  answer: KeptChatAnswer,
  memoryActions: readonly ConversationMemoryActionWire[],
  correlationId: string,
): RouteResult {
  const { request, chat, modelId, memoryContext } = turn;
  const createdAssistant = createKeptAssistantMessage(
    deps,
    request,
    answer,
    modelId,
    result.userMessage,
    correlationId,
  );
  const updatedChat = commitChatAfterTurn(deps, chat, request, modelId, correlationId);
  const [userMessage, assistantMessage] = completeDesktopChatTurn(
    deps,
    turn,
    result.userMessage,
    createdAssistant,
  );
  retainDeliveredTurnImages(deps, request, correlationId);
  runPostCommitConversationMemorySideEffects(
    deps,
    { ...request, sourceMessageId: result.userMessage.id },
    memoryContext,
    memory,
    answer.content,
    assistantMessage.id,
  );
  return {
    status: 200,
    body: {
      chat: updatedChat,
      messages: browserChatMessages([userMessage, assistantMessage]),
      ...(result.response.usage === undefined ? {} : { usage: result.response.usage }),
      memory: { ...memory, actions: memoryActions },
      ...turnDeliveryReceipts(request, result.documentDeliveries ?? []),
    } satisfies DesktopChatSendResponse,
  };
}

// Post-response assembly for the buffered send: redacts the model content, persists the assistant
// message, collects memory actions, and builds the 200 body. Extracted to keep persistModelChatTurn
// within the function-length budget after the ADR-0057 D3 compaction wiring.
async function finalizeBufferedTurn(
  deps: UiHandlerDeps,
  turn: BufferedTurnContext,
  memory: ConversationMemoryResultWire,
  result: BufferedTurnResult,
  abortSignal: AbortSignal,
  correlationId: string | undefined,
): Promise<RouteResult> {
  const { request, modelId, memoryContext } = turn;
  // Issue #631 — redact the model's raw content before persisting and before returning it to the
  // browser, mirroring the grounded-QA path which already applies deps.redactor here.
  const answer = keptChatAnswer(deps, result.response, modelId);
  const memoryActions = await collectMemoryActions(
    deps,
    request,
    memoryContext,
    correlationId ?? UNKNOWN_CORRELATION_ID,
    result.userMessage.id,
  );
  if (requestSignalAborted(abortSignal)) {
    failDesktopChatTurn(deps, request, "cancelled");
    return requestCancelledResult();
  }
  return commitBufferedTurn(
    deps,
    turn,
    memory,
    result,
    answer,
    memoryActions,
    correlationId ?? UNKNOWN_CORRELATION_ID,
  );
}

interface HeldChatDescription {
  readonly proposalId?: string;
  readonly status: ChatGitChangeScope["descriptionStatus"];
  readonly service?: import("./gitDelivery/prDescriptionTypes.js").PrDescriptionApplicationService;
}

async function holdChatDescriptionProposal(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  chat: Chat,
  scope: ChatGitChangeScope,
  artifact: import("@oscharko-dev/keiko-contracts").PrDescriptionArtifact,
  correlationId: string,
): Promise<HeldChatDescription> {
  if (scope.pullRequestNumber === undefined) {
    return { status: artifact.outcome === "complete" ? "current" : artifact.outcome };
  }
  const repository = await resolveGitChangeApplyOwnerAndRepo(deps, chat, correlationId);
  if (!repository.ok) {
    gitChangeDescriptionTargetUnavailable(deps, correlationId, repository.reason);
    return { status: "blocked" };
  }
  const resolution = resolvePrDescriptionApplicationServiceForRequest(
    deps,
    ctx,
    {
      projectId: chat.projectPath,
      ownerAndRepo: repository.ownerAndRepo,
      remoteDigest: repository.remoteDigest,
      prNumber: scope.pullRequestNumber,
      snapshotDigest: scope.snapshotDigest,
    },
    correlationId,
    {},
    gitChangeDescriptionAuthorityScopeFor(scope),
  );
  if (!resolution.ok) return { status: "blocked" };
  const preview = await resolution.service.previewArtifact(artifact);
  return preview.outcome === "preview"
    ? {
        proposalId: preview.preview.proposalId,
        status: preview.preview.status.state,
        service: resolution.service,
      }
    : {
        status: preview.outcome === "observed" ? preview.status.state : "blocked",
        service: resolution.service,
      };
}

function updateChatDescriptionScope(
  deps: UiHandlerDeps,
  chatId: string,
  expected: ChatGitChangeScope,
  held: HeldChatDescription,
): Chat | undefined {
  const current = deps.store.findChatById(chatId);
  const scopes = current?.gitChangeScopes;
  if (current === undefined || scopes === undefined) return undefined;
  const selected = scopes.find((scope) => scope.relationshipId === expected.relationshipId);
  if (selected?.snapshotDigest !== expected.snapshotDigest) return undefined;
  const next = scopes.map((scope): ChatGitChangeScope => {
    if (scope.relationshipId !== expected.relationshipId) return scope;
    const base = { ...scope };
    delete base.descriptionProposalId;
    return {
      ...base,
      descriptionStatus: held.status,
      ...(held.proposalId === undefined ? {} : { descriptionProposalId: held.proposalId }),
    };
  });
  return deps.store.updateChat(chatId, { gitChangeScopes: next });
}

async function generateAdmittedGitChangeTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  scope: ChatGitChangeScope,
  admission: AdmittedTurnHandle,
  signal: AbortSignal,
  correlationId: string,
  waitPolicy: ChatModelWaitPolicy,
): Promise<Awaited<ReturnType<typeof generateGitChangeChatDescription>>> {
  const gatewayTurn = captureGatewayTurnSnapshot(
    deps,
    { ...prepared.request, modelId: prepared.modelId },
    admission.userMessage,
    correlationId,
    false,
  );
  return generateGitChangeChatDescription({
    deps,
    projectPath: prepared.chat.projectPath,
    scope,
    correlationId,
    signal,
    // The stored words only: no attached document and no tool data reaches this prompt.
    history: withCutNotes(
      gatewayHistoryPrefix(gatewayTurn),
      (user) => user.toolTranscript?.cutAnswers,
    ),
    latestIntent: prepared.request.content,
    waitPolicy,
  });
}

function descriptionTurnResponse(
  content: string,
  usage:
    | import("@oscharko-dev/keiko-model-gateway").PrDescription.PrDescriptionGenerationUsage
    | undefined,
): ChatCompletion {
  return {
    content,
    finishReason: "stop",
    ...(usage === undefined
      ? {}
      : {
          usage: {
            requestId: usage.requestId,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            latencyMs: usage.latencyMs,
            costClass: usage.costClass,
          },
        }),
  };
}

function gitChangeGenerationFailureStatus(reason: string): number {
  if (reason === "authority-denied") return 403;
  if (reason === "snapshot-unavailable" || reason === "invalid-snapshot") return 409;
  return 503;
}

function gitChangeGenerationFailure(reason: string): RouteResult {
  return reason === "cancelled"
    ? requestCancelledResult()
    : {
        status: gitChangeGenerationFailureStatus(reason),
        body: errorBody(
          "GIT_CHANGE_DESCRIPTION_UNAVAILABLE",
          "The connected Git change could not produce a current description.",
        ),
      };
}

function rejectUnavailableGitChangeGeneration(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  admission: AdmittedTurnHandle,
  reason: string,
): RouteResult {
  settleRejectedDesktopChatTurn(
    deps,
    prepared,
    admission,
    reason === "cancelled" ? "cancelled" : "failed",
  );
  return gitChangeGenerationFailure(reason);
}

function gitDescriptionScopeFailure(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  correlationId: string | undefined,
): RouteResult | undefined {
  const failure =
    gitDescriptionSkillRefusal(deps, prepared.chat.id, correlationId) ??
    expectedGroundingScopeFailure(prepared.request, prepared.chat);
  if (failure !== undefined) {
    logChatRejection(
      "chat.send.rejected",
      correlationId,
      prepared.modelId,
      deps,
      failure.status,
      "grounding-scope",
    );
  }
  return failure;
}

/**
 * A Git-connected Chat turn writes the change description. It waits through a slow or briefly
 * failing gateway like every Chat turn (owner decision 2026-12-12): `waitPolicy` carries the
 * outage window and the turn's wait notice (a stream frame or the buffered request's status).
 */
export async function persistGitChangeDescriptionTurn(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  abortSignal: AbortSignal,
  waitPolicy: ChatModelWaitPolicy,
): Promise<RouteResult> {
  const scopeFailure = gitDescriptionScopeFailure(deps, prepared, ctx.correlationId);
  if (scopeFailure !== undefined) return scopeFailure;
  const scope = activeGitChangeScope(prepared.chat);
  if (scope === undefined)
    return { status: 409, body: errorBody("GIT_CHANGE_SCOPE_NOT_FOUND", "Scope not found.") };
  const admission = admitDesktopChatTurn(deps, prepared, ctx.correlationId);
  if (admission.kind === "replay") return { status: 200, body: admission.response };
  if (admission.kind === "rejected") return admission.result;
  const releaseSession = beginAppSessionOperation(deps, ctx.req, abortSignal, {
    correlationId: ctx.correlationId,
    surface: "git-description",
  });
  try {
    // A change description is written from the diff alone and never sends memory, so it does
    // not retrieve any either (#4228 R10); cancellation still settles before the provider call.
    const memory =
      bufferedTurnCancellationResult(deps, prepared, abortSignal, admission) ??
      emptyMemoryResult(false);
    if (isRouteResult(memory)) return memory;
    return await completeGitChangeDescriptionTurn(ctx, deps, prepared, scope, admission, {
      memory,
      abortSignal,
      waitPolicy,
    });
  } finally {
    releaseSession();
  }
}

async function completeGitChangeDescriptionTurn(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  scope: ChatGitChangeScope,
  admission: AdmittedTurnHandle,
  turnRun: {
    readonly memory: ConversationMemoryResultWire;
    readonly abortSignal: AbortSignal;
    readonly waitPolicy: ChatModelWaitPolicy;
  },
): Promise<RouteResult> {
  const { memory, abortSignal } = turnRun;
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  const generated = await generateAdmittedGitChangeTurn(
    deps,
    prepared,
    scope,
    admission,
    abortSignal,
    correlationId,
    turnRun.waitPolicy,
  );
  if (generated.status === "unavailable") {
    return rejectUnavailableGitChangeGeneration(deps, prepared, admission, generated.reason);
  }
  const held = await holdChatDescriptionProposal(
    ctx,
    deps,
    prepared.chat,
    scope,
    generated.artifact,
    correlationId,
  );
  if (updateChatDescriptionScope(deps, prepared.chat.id, scope, held) === undefined) {
    held.service?.invalidate();
    failDesktopChatTurn(deps, prepared.request);
    return gitChangeGenerationFailure("snapshot-unavailable");
  }
  const turn = {
    userMessage: admission.userMessage,
    response: descriptionTurnResponse(generated.artifact.markdown, generated.usage),
  };
  const done = await finalizeBufferedTurn(deps, prepared, memory, turn, abortSignal, correlationId);
  if (done.status !== 200) {
    held.service?.invalidate();
    updateChatDescriptionScope(deps, prepared.chat.id, scope, { status: "blocked" });
  }
  return done;
}

export async function handleCreateDesktopChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const body = await readJsonObject(ctx.req);
  if (isRouteResult(body)) return body;
  // An empty local chat makes the model picker reachable even during a cold gateway start.
  // Send and regeneration enforce live readiness at their own inference boundaries.
  if (
    body.creationRequestId !== undefined &&
    !isDesktopChatCreationRequestId(body.creationRequestId)
  ) {
    logChatCreationIntent("refused", ctx.correlationId);
    return {
      status: 400,
      body: errorBody("INVALID_REQUEST", "The chat creation intent is invalid."),
    };
  }
  const explicitModelId = explicitChatModelId(body);
  const replay = await replayDesktopChat(ctx, deps, body, explicitModelId);
  if (replay !== undefined) return replay;
  const modelId = explicitModelId ?? defaultChatModelId(deps, ctx.correlationId);
  const rejection = validateChatModelId(modelId, deps);
  if (rejection !== undefined) {
    logChatCreationRejection(ctx, deps, modelId, rejection.status);
    return rejection;
  }
  return persistDesktopChat(ctx, deps, body, modelId);
}

async function persistDesktopChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  body: Record<string, unknown>,
  modelId: string,
): Promise<RouteResult> {
  try {
    const projectPath = await pickRegisteredProjectPath(body, deps, ctx);
    const project = ensureProject(deps, projectPath, ctx.correlationId);
    const title = desktopChatCreationTitle(body);
    const chat = deps.store.createChat(project.path, title, modelId, {
      correlationId: ctx.correlationId,
      ...(typeof body.creationRequestId === "string"
        ? {
            creationRequestId: body.creationRequestId,
            automaticModelSelection: explicitChatModelId(body) === undefined,
          }
        : {}),
    });
    if (explicitChatModelId(body) !== undefined) {
      const by = body.modelCarriedOver === true ? "turn" : "pick";
      rememberChatModelChoice(deps, modelId, ctx.correlationId ?? UNKNOWN_CORRELATION_ID, by);
    }
    const envelope = await chatEnvelope(deps, project, chat, ctx);
    logChatCreationOpenedEvent(
      ctx.correlationId,
      readinessObservationOf(deps, chat.selectedModel) ?? "ready",
      modelIdEvidence(chat.selectedModel),
    );
    return { status: 201, body: envelope };
  } catch (error) {
    if (error instanceof UiStoreError) {
      return {
        status: error.status,
        body: errorBody(error.code, redactErrorMessage(error.message, deps)),
      };
    }
    throw error;
  }
}

function desktopChatCreationTitle(body: Record<string, unknown>): string {
  return typeof body.title === "string" && body.title.trim().length > 0
    ? body.title.trim()
    : DEFAULT_CHAT_TITLE;
}

async function replayDesktopChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  body: Record<string, unknown>,
  requestedModelId: string | undefined,
): Promise<RouteResult | undefined> {
  if (typeof body.creationRequestId !== "string") return undefined;
  try {
    const projectPath = await pickRegisteredProjectPath(body, deps, ctx);
    const chat = deps.store.replayChatCreation({
      requestId: body.creationRequestId,
      projectPath,
      title: desktopChatCreationTitle(body),
      requestedModelId,
      branchLabel: undefined,
      correlationId: ctx.correlationId,
    });
    if (chat === undefined) return undefined;
    const project = deps.store.listProjects().find((item) => item.path === projectPath);
    if (project === undefined) throw new UiStoreError("NOT_FOUND", "Project not found.", 404);
    return { status: 201, body: await chatEnvelope(deps, project, chat, ctx) };
  } catch (error) {
    if (error instanceof UiStoreError) {
      return {
        status: error.status,
        body: errorBody(error.code, redactErrorMessage(error.message, deps)),
      };
    }
    throw error;
  }
}

// Issue #623 — validate the project path, returning a typed 400 RouteResult on failure instead of
// letting validateProjectPath throw into the generic 500 handler. Kept as a helper so the send
// handler stays within the complexity budget.
function normalizeDesktopProjectPath(
  projectPath: string,
  deps: UiHandlerDeps,
): string | RouteResult {
  try {
    return asParsedOrRouteResult<string>(validateProjectPath(projectPath, { mustExist: false }));
  } catch (error) {
    return asParsedOrRouteResult<string>(desktopChatErrorResult(error, deps));
  }
}

// Resolves the optional conversation memory context, surfacing a typed RouteResult on lookup
// failure. Extracted so handleSendDesktopChat stays within the complexity budget.
function resolveDesktopMemoryContext(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  normalizedProjectPath: string,
): ConversationMemoryRuntimeContext | RouteResult | undefined {
  if (request.memory === undefined) return undefined;
  return resolveConversationMemoryContext(deps, normalizedProjectPath, request.chatId);
}

// #152 — the front-matter shared by the buffered and streaming send paths: parse → normalize path →
// find chat → resolve+validate model → #149 modality guardrail → resolve memory context. Returns a
// RouteResult on ANY failure (the streaming path RETURNS it as a JSON error BEFORE any SSE header, so
// the client can fall back to the buffered route). On success it returns the validated send context.
// Behaviour-preserving extraction from handleSendDesktopChat — the ordering of every guardrail is
// unchanged, so the buffered path's tests stay byte-identical.
export interface PreparedDesktopChatSend {
  readonly request: SendDesktopChatRequest;
  readonly chat: Chat;
  readonly modelId: string;
  readonly memoryContext: ConversationMemoryRuntimeContext | undefined;
  readonly turnIdentityContent: string;
}

export interface DesktopChatExecutionAdmission {
  readonly gatewayConfigGeneration: number | undefined;
}

export interface ParsedDesktopChatSend {
  readonly request: SendDesktopChatRequest;
  readonly chat: Chat;
  readonly normalizedProjectPath: string;
}

interface PreparedDesktopChatRegenerate {
  readonly request: RegenerateDesktopChatRequest;
  readonly chat: Chat;
  readonly modelId: string;
  readonly turn: {
    readonly assistant: ChatMessage;
    readonly user: ChatMessage;
    readonly beforeAssistant: readonly ChatMessage[];
  };
  readonly memoryRequest: SendDesktopChatRequest;
  readonly memoryContext: ConversationMemoryRuntimeContext | undefined;
  readonly executionAdmission: DesktopChatExecutionAdmission;
}

interface ParsedDesktopChatRegenerate {
  readonly request: RegenerateDesktopChatRequest;
  readonly chat: Chat;
}

export async function parseDesktopChatSend(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal?: AbortSignal,
): Promise<ParsedDesktopChatSend | RouteResult> {
  const modelPicksAtSend = chatModelPicks(deps);
  const body = await readJsonObject(ctx.req, signal);
  if (isRouteResult(body)) return body;
  const refusal = attachmentCountRefusal(body, ctx.correlationId);
  if (refusal !== undefined) return refusal;
  const parsedRequest = sendRequestFromBody(body, ctx);
  if (isRouteResult(parsedRequest)) return parsedRequest;
  const hasImages = parsedRequest.attachments.some((attachment) => attachment.kind === "image");
  const attachmentAuthority = hasImages ? chatAttachmentAuthority(deps, ctx.req) : undefined;
  const request: SendDesktopChatRequest = {
    ...parsedRequest,
    modelPicksAtSend,
    ...(attachmentAuthority === undefined ? {} : { attachmentAuthority }),
  };
  const normalizedProjectPath = normalizeDesktopProjectPath(request.projectPath, deps);
  if (isRouteResult(normalizedProjectPath)) return normalizedProjectPath;
  const chat = findChat(deps, normalizedProjectPath, request.chatId);
  if (chat === undefined) {
    return { status: 404, body: errorBody("NOT_FOUND", "Chat not found.") };
  }
  return { request, chat, normalizedProjectPath };
}

export function validateDesktopChatSend(
  parsed: ParsedDesktopChatSend,
  deps: UiHandlerDeps,
): PreparedDesktopChatSend | RouteResult {
  const { request, chat, normalizedProjectPath } = parsed;
  const modelId = request.modelId ?? chat.selectedModel;
  // MIME, byte-budget, path, chat, and memory-scope checks remain pre-admission trust guards.
  // Model existence and modality are execution availability, so a valid final transcript is
  // admitted before those mutable deployment checks and can be retried with the same identity.
  const safety = validateConversationPayloadSafety({
    attachments: request.attachments,
    documentContext: request.documentContext,
  });
  if (!safety.ok) {
    return { status: 400, body: errorBody(safety.code, safety.message) };
  }
  const memoryContext = resolveDesktopMemoryContext(deps, request, normalizedProjectPath);
  if (isRouteResult(memoryContext)) return memoryContext;
  return {
    request,
    chat,
    modelId,
    memoryContext,
    turnIdentityContent: desktopChatTurnIdentityContent(request, chat, modelId, memoryContext),
  };
}

function expectedGroundingScopeFailure(
  request: SendDesktopChatRequest,
  chat: Chat,
): RouteResult | undefined {
  if (
    request.expectedGroundingScopeIdentity === undefined ||
    request.expectedGroundingScopeIdentity === deriveChatGroundingScopeIdentity(chat)
  )
    return undefined;
  return {
    status: 409,
    body: errorBody(
      "GROUNDING_SCOPE_CHANGED",
      "The grounded source scope changed before the turn could run.",
    ),
  };
}

export function validateDesktopChatExecution(
  request: SendDesktopChatRequest,
  chat: Chat,
  modelId: string,
  deps: UiHandlerDeps,
): RouteResult | undefined {
  const scopeFailure = expectedGroundingScopeFailure(request, chat);
  if (scopeFailure !== undefined) return scopeFailure;
  if (hasGroundingScope(chat)) {
    return {
      status: 409,
      body: errorBody(
        "GROUNDING_SCOPE_CHANGED",
        "The chat grounding mode changed before the turn could run.",
      ),
    };
  }
  const invalidModel = invalidChatModelResult(modelId, deps);
  if (invalidModel !== undefined) return invalidModel;
  const validation = validateConversationPayload({
    modelId,
    modelCapabilities: modelCapabilityRegistry(deps),
    attachments: request.attachments,
    documentContext: request.documentContext,
  });
  return validation.ok
    ? undefined
    : { status: 400, body: errorBody(validation.code, validation.message) };
}

export function captureDesktopChatExecutionAdmission(
  request: SendDesktopChatRequest,
  chat: Chat,
  modelId: string,
  deps: UiHandlerDeps,
  rejectionContext?: ChatReadinessRejectionContext,
): DesktopChatExecutionAdmission | RouteResult {
  const invalidExecution = validateDesktopChatExecution(request, chat, modelId, deps);
  const rejectionReason =
    invalidExecution === undefined ? undefined : chatExecutionRejectionReason(invalidExecution);
  if (
    invalidExecution !== undefined &&
    rejectionContext !== undefined &&
    rejectionReason !== undefined
  ) {
    logChatRejection(
      rejectionContext.operation,
      rejectionContext.correlationId,
      modelId,
      deps,
      invalidExecution.status,
      rejectionReason,
    );
  }
  return invalidExecution ?? { gatewayConfigGeneration: deps.gatewayConfig?.generation() };
}

export function validateDesktopChatProviderBoundary(
  modelId: string,
  admission: DesktopChatExecutionAdmission,
  deps: UiHandlerDeps,
): RouteResult | undefined {
  const reason = desktopChatProviderBoundaryRejectionReason(modelId, admission, deps);
  if (reason === undefined) return undefined;
  if (reason === "generation") {
    return {
      status: 409,
      body: errorBody(
        "GATEWAY_CONFIG_CHANGED",
        "The model gateway configuration changed before the turn could run.",
      ),
    };
  }
  return unreadyChatModelResult();
}

export function desktopChatProviderBoundaryRejectionReason(
  modelId: string,
  admission: DesktopChatExecutionAdmission,
  deps: UiHandlerDeps,
): ChatRejectionReason | undefined {
  const holder = deps.gatewayConfig;
  if (holder === undefined) return undefined;
  if (holder.generation() !== admission.gatewayConfigGeneration) return "generation";
  return currentConversationReady(deps, modelId) ? undefined : "readiness";
}

export function validateCurrentDesktopChatSend(
  prepared: Pick<ParsedDesktopChatSend, "request" | "chat">,
  deps: UiHandlerDeps,
): PreparedDesktopChatSend | RouteResult {
  const chat = deps.store.findChatById(prepared.request.chatId);
  if (chat?.projectPath !== prepared.chat.projectPath) {
    return { status: 404, body: errorBody("NOT_FOUND", "Chat not found.") };
  }
  const closed = chatClosedResult(chat);
  if (closed !== undefined) return closed;
  return validateDesktopChatSend(
    { request: prepared.request, chat, normalizedProjectPath: chat.projectPath },
    deps,
  );
}

// ─── Issue #3400 (epic #3384) — git-change description-authority admission ─────────────────────
//
// A chat's connected git-change scope is not model-egress authority by itself (Architecture
// Invariants: "Connecting context is not model-egress authority"). Every turn on a git-change-
// scoped chat re-derives the server-minted description authority (#3399, contract correction 4)
// before any snapshot content reaches the Model Gateway. `deps.gitChangeDescriptionAuthorityPort`
// is a direct, official `UiHandlerDeps` field (description-composition-closeout): production
// composition threads the SAME minted port onto it and onto `gitDeliveryDescriptionAuthority`
// (deps.test.ts pins the two are `===`) — `undefined` (an unqualified runtime host, or a test
// fixture that never wired one) fails admission CLOSED, never open: no port to consult is exactly
// the same as no live authority record.

// The scope always keys on the immutable base/head pair rather than a PR identity: `remoteDigest`
// (correction 6) plus `baseRef`/`headRef` are present on every connected git-change scope whether
// or not a pull request was resolved, while the PR-identity variant of
// `GitDeliveryDescriptionAuthorityScope` needs an `ownerAndRepo` slug this wire shape deliberately
// does not carry (correction 2 admits only safe, server-issued facts). The accepted buffered or
// streamed turn mints this scope immediately before admission, using the accepted per-turn mode;
// connect/refresh only persists context and never grants later model egress. The shared scope
// producer keeps turn admission, artifact retention and governed apply on one exact identity.
// #3400/#3401 final-audit F1: the closed reason a denied Chat admission carries — distinguishes a
// description authority record that existed for the exact scope but has passed its `expiresAt`
// from every other closed case (no port wired at all, or a scope that was never minted), reusing
// `authorizeGitDeliveryModelEgress`'s own expired-vs-absent discriminant rather than a second one.
export type { GitChangeDescriptionTurnDenial } from "./chat-activity.js";

export type GitChangeDescriptionTurnAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: GitChangeDescriptionTurnDenial };

/**
 * Admits only when a live, unexpired description authority record exists for the EXACT scope
 * (remoteDigest, base/head, snapshotDigest) the caller re-derived just now — never a cached or
 * assumed admission. A denial carries the closed reason: `authority-expired` when the record was
 * minted for this exact scope and has since expired, `model-egress-denied` for every other closed
 * case (no port wired, or a scope that was never minted).
 */
export function admitGitChangeDescriptionTurn(
  deps: UiHandlerDeps,
  scope: ChatGitChangeScope,
  nowIso: string,
): GitChangeDescriptionTurnAdmission {
  const port = deps.gitChangeDescriptionAuthorityPort;
  if (port === undefined) return { admitted: false, reason: "model-egress-denied" };
  const decision = authorizeGitDeliveryModelEgress(
    port,
    gitChangeDescriptionAuthorityScopeFor(scope),
    nowIso,
  );
  if (decision.allowed) return { admitted: true };
  return {
    admitted: false,
    reason: decision.reason === "authority-expired" ? "authority-expired" : "model-egress-denied",
  };
}

function logGitChangeTurnAuthority(
  correlationId: string | undefined,
  admission: GitChangeDescriptionTurnAdmission,
  relationshipId: string,
): void {
  logGitChangeTurnAuthorityEvent(correlationId, admission, relationshipId);
}

// V1 connects at most one git-change comparison per chat in practice; a chat that somehow carries
// several treats the most-recently-connected one as the active turn scope.
export function activeGitChangeScope(chat: Chat): ChatGitChangeScope | undefined {
  const scopes = chat.gitChangeScopes;
  return scopes?.at(-1);
}

/**
 * Denies a normal Chat turn on a git-change-connected chat BEFORE the Model Gateway is reached
 * when the description authority for its active scope is missing or expired. Returns `undefined`
 * (proceed) for a chat with no connected git-change scope at all.
 */
// Exported so the streaming send path (chat-stream-handlers.ts) re-derives the SAME admission —
// via the SAME formula, never a restated copy — rather than only the buffered /api/desktop/chat
// path gating a git-change-connected chat. Both are real client transports for sending a turn.
export function admitGitChangeScopedTurn(
  deps: UiHandlerDeps,
  chat: Chat,
  acceptedMode: CodingWorkbenchMode | undefined,
  correlationId: string | undefined,
): RouteResult | undefined {
  const scope = activeGitChangeScope(chat);
  if (scope === undefined) return undefined;
  const effectiveCorrelationId = correlationId ?? UNKNOWN_CORRELATION_ID;
  if (acceptedMode === undefined || deps.mintDescriptionAuthority === undefined) {
    const admission = { admitted: false, reason: "model-egress-denied" } as const;
    logGitChangeTurnAuthority(effectiveCorrelationId, admission, scope.relationshipId);
    return {
      status: 409,
      body: errorBody(
        "GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED",
        "The description authority for this connected Git change is missing or has expired.",
      ),
    };
  }
  const nowIso = new Date().toISOString();
  deps.mintDescriptionAuthority({
    scope: gitChangeDescriptionAuthorityScopeFor(scope),
    requestedMode: acceptedMode,
    nowIso,
    correlationId: effectiveCorrelationId,
  });
  const admission = admitGitChangeDescriptionTurn(deps, scope, nowIso);
  logGitChangeTurnAuthority(effectiveCorrelationId, admission, scope.relationshipId);
  if (admission.admitted) return undefined;
  return {
    status: 409,
    body: errorBody(
      "GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED",
      "The description authority for this connected Git change is missing or has expired.",
    ),
  };
}

export function admitPreparedGitChangeTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  correlationId: string | undefined,
): RouteResult | undefined {
  if (activeGitChangeScope(prepared.chat) === undefined) return undefined;
  return (
    gitDescriptionScopeFailure(deps, prepared, correlationId) ??
    admitGitChangeScopedTurn(
      deps,
      prepared.chat,
      acceptedGitChangeChatMode(deps, prepared.request),
      correlationId,
    )
  );
}

export function acceptedGitChangeChatMode(
  deps: Pick<UiHandlerDeps, "codingRuntimeDeploymentCeiling">,
  request: Pick<SendDesktopChatRequest, "memory">,
): CodingWorkbenchMode | undefined {
  const requestedMode = request.memory?.mode;
  return requestedMode === undefined
    ? undefined
    : resolveEffectiveCodingWorkbenchMode(requestedMode, deps.codingRuntimeDeploymentCeiling);
}

// ─── Issue #3400 — apply routes only through the description application service (#3399) ────────
//
// Frozen Product Decision 6 / issue correction 1: the ONLY admitted write from a git-change-
// connected Chat is a body-only description apply through the existing #3399 service. Final-audit
// F7: production composition now reaches this handler with a real, composed
// `PrDescriptionApplicationService` (`deps.prDescriptionApplicationService`, deps.ts's own
// composition root) — a typed field, no optional-cast seam. Absent under the same closed
// condition `deps.prDescriptionGeneration` is absent under (no configured model profile), apply is
// unavailable — it NEVER falls back to `executeGovernedPullRequest` (prExecution.ts), which is the
// only other PR-update path and is coupled title+body+base, not body-only.

/**
 * Applies an already-approved PR-description proposal through the existing body-only service.
 * Returns `undefined` when the service is not yet composed (apply unavailable) rather than
 * substituting any other write path.
 */
export function applyGitChangeDescription(
  deps: UiHandlerDeps,
  proposalId: string,
  lease: object,
): Promise<PrDescriptionApplicationResult> | undefined {
  return deps.prDescriptionApplicationService?.executeApproved(proposalId, lease);
}

// ─── Issue #3400 — the real handler Chat reaches for the apply action (final-audit F5) ──────────
//
// Before this fix, `applyGitChangeDescription` above had zero production callers: nothing ever
// invoked it from a route, so the apply effect was reachable only in tests. This handler is that
// caller. A Chat-connected git-change scope only ever names a repository via `remoteDigest`
// (contract correction 6) and only carries a `pullRequestNumber` once a PR was resolved at connect
// time, so `ownerAndRepo` (the raw slug #3399's admission needs) is re-derived live from the SAME
// trusted repository root the connect flow used, through the SAME git-membership check
// (`resolveChatRepository`) and the SAME GitHub-reader authorization gate every other git-change
// route reuses -- never a fresh, browser-authored identity.
//
// routes.ts registers the approve/review/apply handlers lazily to avoid the existing ESM cycle;
// every request names only the server-held Chat scope and proposal.
interface GitChangeApplyDescriptionRequest {
  readonly chatId: string;
  readonly relationshipId: string;
  readonly proposalId: string;
}

const GIT_CHANGE_APPLY_DESCRIPTION_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "chatId",
  "relationshipId",
  "proposalId",
]);

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Every field beyond this closed set is rejected before any lookup runs -- the same
// "binding smuggling" guard prDescriptionRoutes.ts's own `baseFields` applies: a request that adds
// `ownerAndRepo`, `prNumber`, or any other field this action never accepts is refused at
// validation, never silently ignored.
function parseGitChangeApplyDescriptionRequest(
  value: unknown,
): GitChangeApplyDescriptionRequest | undefined {
  if (!isRecord(value) || !hasOnlyAllowedKeys(value, GIT_CHANGE_APPLY_DESCRIPTION_KEYS)) {
    return undefined;
  }
  if (value.schemaVersion !== "1") return undefined;
  const { chatId, relationshipId, proposalId } = value;
  if (!nonEmptyString(chatId) || !nonEmptyString(relationshipId) || !nonEmptyString(proposalId)) {
    return undefined;
  }
  return { chatId, relationshipId, proposalId };
}

interface FoundGitChangeApplyScope {
  readonly chat: Chat;
  readonly scope: ChatGitChangeScope;
}

function findConnectedGitChangeScope(
  deps: UiHandlerDeps,
  chatId: string,
  relationshipId: string,
): FoundGitChangeApplyScope | undefined {
  const chat = deps.store.findChatById(chatId);
  if (chat === undefined) return undefined;
  const scope = (chat.gitChangeScopes ?? []).find(
    (entry) => entry.relationshipId === relationshipId,
  );
  return scope === undefined ? undefined : { chat, scope };
}

// Re-derives `ownerAndRepo` live rather than reading it from the persisted scope (which never
// stores it -- only its `remoteDigest`, contract correction 6): the SAME resolution the connect
// flow performs for pull-request mode, so a live apply always checks the repository's CURRENT
// GitHub-reader grant rather than trusting one observed at connect time.
type GitChangeRepositoryResolution =
  | { readonly ok: true; readonly ownerAndRepo: string; readonly remoteDigest: string }
  | {
      readonly ok: false;
      readonly reason: GitChangeDescriptionTargetDenial;
    };

async function resolveGitChangeApplyOwnerAndRepo(
  deps: UiHandlerDeps,
  chat: Chat,
  correlationId: string,
): Promise<GitChangeRepositoryResolution> {
  const runner = observedGitRunner(
    defaultGitProcessRunner,
    deps.activityLog ?? processServerLogSink(),
    correlationId,
  );
  const repository = await resolveChatRepository(chat.projectPath, runner, 30_000);
  if (repository === undefined) return { ok: false, reason: "repository-unavailable" };
  if (!isGitHubIssueReaderAuthorized(deps, repository.repositoryRoot, { correlationId })) {
    return { ok: false, reason: "reader-unauthorized" };
  }
  const origin = await githubRemoteOriginFor(repository.repositoryRoot, deps, undefined, {
    correlationId,
  });
  return origin === undefined
    ? { ok: false, reason: "remote-unresolved" }
    : {
        ok: true,
        ownerAndRepo: origin.ownerAndRepo,
        remoteDigest: githubOriginDigest(origin),
      };
}

function gitChangeApplyUnavailableResult(): RouteResult {
  return {
    status: 409,
    body: errorBody(
      "GIT_CHANGE_APPLY_UNAVAILABLE",
      "This connected Git change has no pull request to apply a description to.",
    ),
  };
}

function gitChangeDescriptionTargetUnavailable(
  deps: UiHandlerDeps,
  correlationId: string,
  reason: Exclude<GitChangeRepositoryResolution, { readonly ok: true }>["reason"],
): RouteResult {
  logGitChangeDescriptionTargetDenied(
    deps.activityLog ?? processServerLogSink(),
    correlationId,
    reason,
  );
  const unauthorized = reason === "reader-unauthorized";
  let errorCode = "GIT_CHANGE_APPLY_REMOTE_UNRESOLVED";
  if (unauthorized) {
    errorCode = "GIT_CHANGE_APPLY_READER_UNAUTHORIZED";
  } else if (reason === "repository-unavailable") {
    errorCode = "GIT_CHANGE_APPLY_REPOSITORY_UNAVAILABLE";
  }
  return {
    status: unauthorized ? 403 : 409,
    body: errorBody(
      errorCode,
      unauthorized
        ? "Repository-reader authority is required for this connected Git change."
        : "The connected Git repository identity is unavailable.",
    ),
  };
}

interface GitChangeApplyDescriptionTarget {
  readonly request: GitChangeApplyDescriptionRequest;
  readonly baseFields: PrDescriptionBaseFields;
  readonly scope: ChatGitChangeScope;
}

async function resolveGitChangeApplyTarget(
  deps: UiHandlerDeps,
  request: GitChangeApplyDescriptionRequest,
  correlationId: string,
): Promise<GitChangeApplyDescriptionTarget | RouteResult> {
  const found = findConnectedGitChangeScope(deps, request.chatId, request.relationshipId);
  if (found === undefined) {
    return { status: 404, body: errorBody("GIT_CHANGE_SCOPE_NOT_FOUND", "Scope not found.") };
  }
  if (found.scope.pullRequestNumber === undefined) return gitChangeApplyUnavailableResult();
  const repository = await resolveGitChangeApplyOwnerAndRepo(deps, found.chat, correlationId);
  if (!repository.ok) {
    return gitChangeDescriptionTargetUnavailable(deps, correlationId, repository.reason);
  }
  return {
    request,
    scope: found.scope,
    baseFields: {
      projectId: found.chat.projectPath,
      ownerAndRepo: repository.ownerAndRepo,
      remoteDigest: repository.remoteDigest,
      prNumber: found.scope.pullRequestNumber,
      snapshotDigest: found.scope.snapshotDigest,
    },
  };
}

function logGitChangeApplyOutcome(
  deps: UiHandlerDeps,
  correlationId: string,
  outcome: PrDescriptionApplicationResult["outcome"],
): void {
  logGitChangeApply(deps.activityLog ?? processServerLogSink(), correlationId, outcome);
}

/**
 * Final-audit F5: the real handler Chat reaches for the apply action. Resolves the connected
 * git-change scope, reuses #3399's own admitted service factory for the exact (project,
 * repository, PR) the scope now names, consumes the one-use approval, and executes through
 * `applyGitChangeDescription` above -- the SAME narrow gateway, never a second write path.
 */
export const createHandleGitChangeApplyDescription = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const cancellation = createRequestCancellation(ctx, "git-change description apply cancelled");
    const parsed = await readJsonObject(ctx.req, cancellation.signal).finally(cancellation.dispose);
    if (isRouteResult(parsed)) return parsed;
    const request = parseGitChangeApplyDescriptionRequest(parsed);
    if (request === undefined) {
      return { status: 400, body: errorBody("BAD_REQUEST", "Invalid apply-description request.") };
    }
    const target = await resolveGitChangeApplyTarget(deps, request, correlationId);
    if (!("baseFields" in target)) return target;
    const resolution = resolvePrDescriptionApplicationServiceForRequest(
      deps,
      ctx,
      target.baseFields,
      correlationId,
      options,
      gitChangeDescriptionAuthorityScopeFor(target.scope),
    );
    if (!resolution.ok) return resolution.result;
    const lease = resolution.service.consumeApproval(request.proposalId);
    if (lease === undefined) {
      return {
        status: 409,
        body: errorBody("GIT_CHANGE_APPLY_UNKNOWN_PROPOSAL", "Proposal is unknown or expired."),
      };
    }
    const applied = await applyGitChangeDescription(
      { ...deps, prDescriptionApplicationService: resolution.service },
      request.proposalId,
      lease,
    );
    if (applied === undefined) return gitChangeApplyUnavailableResult();
    updateChatDescriptionScope(deps, target.request.chatId, target.scope, {
      status: applied.outcome === "observed" ? applied.status.state : "blocked",
    });
    logGitChangeApplyOutcome(deps, correlationId, applied.outcome);
    return { status: 200, body: deps.redactor(applied) };
  };
};

/** Issues the one-use approval for the exact Chat-held artifact and snapshot-bound service. */
export const createHandleGitChangeApproveDescription = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const cancellation = createRequestCancellation(
      ctx,
      "git-change description approval cancelled",
    );
    const parsed = await readJsonObject(ctx.req, cancellation.signal).finally(cancellation.dispose);
    if (isRouteResult(parsed)) return parsed;
    const request = parseGitChangeApplyDescriptionRequest(parsed);
    if (request === undefined) {
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "Invalid approve-description request."),
      };
    }
    const target = await resolveGitChangeApplyTarget(deps, request, correlationId);
    if (!("baseFields" in target)) return target;
    const resolution = resolvePrDescriptionApplicationServiceForRequest(
      deps,
      ctx,
      target.baseFields,
      correlationId,
      options,
      gitChangeDescriptionAuthorityScopeFor(target.scope),
    );
    if (!resolution.ok) return resolution.result;
    const issued = resolution.service.issueApproval(request.proposalId);
    if (issued === undefined) {
      return {
        status: 409,
        body: errorBody("GIT_CHANGE_APPROVE_UNKNOWN_PROPOSAL", "Proposal is unknown or expired."),
      };
    }
    return {
      status: 200,
      body: deps.redactor({
        schemaVersion: "1",
        proposalId: request.proposalId,
        expiresAt: new Date(issued.expiresAtMs).toISOString(),
      }),
    };
  };
};

/** Returns the exact Chat-held proposal body without invoking description generation again. */
export const createHandleGitChangeReviewDescription = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const cancellation = createRequestCancellation(ctx, "git-change description review cancelled");
    const parsed = await readJsonObject(ctx.req, cancellation.signal).finally(cancellation.dispose);
    if (isRouteResult(parsed)) return parsed;
    const request = parseGitChangeApplyDescriptionRequest(parsed);
    if (request === undefined) {
      return { status: 400, body: errorBody("BAD_REQUEST", "Invalid review-description request.") };
    }
    const target = await resolveGitChangeApplyTarget(deps, request, correlationId);
    if (!("baseFields" in target)) return target;
    const resolution = resolvePrDescriptionApplicationServiceForRequest(
      deps,
      ctx,
      target.baseFields,
      correlationId,
      options,
      gitChangeDescriptionAuthorityScopeFor(target.scope),
    );
    if (!resolution.ok) return resolution.result;
    const review = resolution.service.review(request.proposalId);
    return review === undefined
      ? {
          status: 409,
          body: errorBody("GIT_CHANGE_REVIEW_UNKNOWN_PROPOSAL", "Proposal is unknown or expired."),
        }
      : { status: 200, body: deps.redactor({ outcome: "preview", preview: review }) };
  };
};

export async function handleSendDesktopChat(
  ctx: RouteContext,
  requestDeps: UiHandlerDeps,
): Promise<RouteResult> {
  const deps = chatTurnRequestDeps(requestDeps, ctx);
  const cancellation = createChatApprovalRequest(ctx, deps, "desktop chat request cancelled");
  try {
    const parsed = await parseDesktopChatSend(ctx, deps, cancellation.signal);
    if (cancellation.signal.aborted) return requestCancelledResult();
    if (isRouteResult(parsed)) return parsed;
    if (hasMixedJiraGroundingScope(parsed.chat))
      return await runMixedGroundedChat(parsed, deps, cancellation.signal, ctx.correlationId, {
        request: ctx.req,
        onAdmitted: cancellation.admit,
      });
    const prepared = validateDesktopChatSend(parsed, deps);
    if (isRouteResult(prepared)) return prepared;
    const gitChangeDenial = admitPreparedGitChangeTurn(deps, prepared, ctx.correlationId);
    if (gitChangeDenial !== undefined) return gitChangeDenial;
    const inspection = inspectDesktopChatTurn(deps, prepared);
    if (inspection.kind === "replay")
      return logChatResponse({ status: 200, body: inspection.response }, ctx.correlationId);
    if (inspection.kind === "rejected") return inspection.result;
    const result = await runSerializedChatTurn(
      deps,
      parsed.request.chatId,
      cancellation.signal,
      async () => {
        if (activeGitChangeScope(prepared.chat) === undefined) {
          await raceAbort(
            awaitInitializedConversationReadiness(deps, prepared.modelId, ctx.correlationId),
            cancellation.signal,
          );
        }
        const current = validateCurrentDesktopChatSend(parsed, deps);
        if (isRouteResult(current)) return current;
        // Re-derived immediately before dispatch (not only at the earlier fast-fail check above):
        // a queued turn may wait long enough for the authority to expire in between.
        const gitChangeDenial =
          chatTurnBrowserSessionEnded(ctx.req, deps, ctx.correlationId, "POST /api/desktop/chat") ??
          admitPreparedGitChangeTurn(deps, current, ctx.correlationId);
        if (gitChangeDenial !== undefined) return gitChangeDenial;
        return persistCurrentDesktopChat(ctx, deps, current, cancellation);
      },
      cancellation.controller,
      ctx.correlationId,
    );
    return interruptedChatResponse(result, cancellation.signal, deps, ctx);
  } finally {
    cancellation.dispose();
  }
}

function persistCurrentDesktopChat(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  request: ReturnType<typeof createChatApprovalRequest>,
): Promise<RouteResult> {
  return activeGitChangeScope(prepared.chat) === undefined
    ? persistModelChatTurn(
        deps,
        prepared,
        request.signal,
        ctx.correlationId,
        ctx.req,
        request.admit,
      )
    : persistGitChangeDescriptionTurn(
        ctx,
        deps,
        prepared,
        request.signal,
        bufferedChatWaitPolicy(deps, ctx.req, ctx.correlationId),
      );
}

function interruptedChatResponse(
  result: RouteResult | typeof CHAT_TURN_WAIT_CANCELLED,
  signal: AbortSignal,
  deps: UiHandlerDeps,
  ctx: RouteContext,
): RouteResult {
  const response =
    result === CHAT_TURN_WAIT_CANCELLED
      ? (chatAuthenticationInterruption(
          signal,
          deps,
          ctx.correlationId,
          "POST /api/desktop/chat",
        ) ?? requestCancelledResult())
      : result;
  return logChatResponse(response, ctx.correlationId);
}

function requestCancelledResult(): RouteResult {
  return { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") };
}

interface CanonicalTurnMemoryMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface CanonicalTurnMemoryRequest {
  readonly chatId: string;
  readonly projectPath: string;
  readonly clientTurnId?: string | undefined;
  readonly messages: readonly CanonicalTurnMemoryMessage[];
  readonly modelId: string | undefined;
  readonly memory: ParsedConversationMemoryRequest | undefined;
  readonly groundingKind?: NonNullable<ChatMessage["groundedAnswer"]>["groundingKind"] | undefined;
  // The stored id of the request's one user message, when the caller committed it.
  readonly sourceMessageId?: string | undefined;
}

function canonicalTurnCombinedText(messages: readonly CanonicalTurnMemoryMessage[]): string {
  return messages
    .map((message) => message.content)
    .join("\n")
    .trim();
}

function canonicalTurnAsSendRequest(
  request: CanonicalTurnMemoryRequest,
  content: string,
): SendDesktopChatRequest {
  return {
    chatId: request.chatId,
    projectPath: request.projectPath,
    content,
    modelId: request.modelId,
    documentContext: [],
    attachments: [],
    memory: request.memory,
    discussionMode: undefined,
    ...(request.clientTurnId === undefined ? {} : { clientTurnId: request.clientTurnId }),
  };
}

function canonicalMessageMemoryActions(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  request: CanonicalTurnMemoryRequest,
  context: ConversationMemoryRuntimeContext,
  message: { readonly content: string; readonly ordinal: number },
  correlationId: string,
): Promise<ConversationMemoryActionWire[]> {
  const refusal = refusedMemoryStatement(
    deps,
    { content: message.content, memory: request.memory },
    correlationId,
  );
  if (refusal !== undefined) return Promise.resolve(refusal);
  const scopes = conversationMemoryScopes(context);
  // A grounded request holds only this turn, so the last turn comes from the conversation.
  const previousMessage = previousUserMessageReader(deps, message.content, context.conversationId);
  const previousStatement = (): string | undefined =>
    previousContent(request.messages, message.ordinal) ?? previousMessage()?.content;
  const outcomes = extractCandidatesFromUserText(
    message.content,
    buildCaptureContext(
      context,
      requestMemorySurface(request, context.sourceSurface),
      request.clientTurnId,
      message.ordinal,
    ),
    memoryCapturePolicyForDeps(deps, {
      resolver: createMemoryTargetResolver(vault),
      rememberScopeKind: "user",
      forgetResolver: createMemoryForgetResolver(vault, {
        scopes,
        conversationId: context.conversationId,
        lastTurnStartedAt: () => previousMessage()?.timestamp,
        previousMessageId: () => previousMessage()?.id,
        previousStatement,
      }),
    }),
  );
  recordForgetNotStored(message.content, outcomes, correlationId);
  return captureActionsFromOutcomes(
    outcomes,
    deps,
    resolveMemoryCaptureAutonomyMode(deps, request.memory?.mode),
    request.memory?.surface ?? "desktop",
    request.clientTurnId !== undefined,
    { scopes, previousStatement, correlationId },
  );
}

function collectCanonicalTurnLocalMemoryActions(
  deps: UiHandlerDeps,
  request: CanonicalTurnMemoryRequest,
  context: ConversationMemoryRuntimeContext | undefined,
  correlationId: string,
): Promise<readonly ConversationMemoryActionWire[]> {
  const vault = deps.memoryVault;
  if (context === undefined || vault === undefined) {
    return Promise.resolve([]);
  }
  const source = contextWithMessageSurface(context, deps.store, request.sourceMessageId);
  return request.messages.reduce<Promise<ConversationMemoryActionWire[]>>(
    async (previous, message, ordinal) => {
      const actions = await previous;
      if (message.role !== "user") return actions;
      const current = { content: message.content, ordinal };
      actions.push(
        ...(await canonicalMessageMemoryActions(
          deps,
          vault,
          request,
          source,
          current,
          correlationId,
        )),
      );
      return actions;
    },
    Promise.resolve([]),
  );
}

interface CanonicalTurnSaliencePair {
  readonly userText: string;
  readonly assistantText: string;
}

function pushCanonicalTurnSaliencePair(
  pairs: CanonicalTurnSaliencePair[],
  userParts: readonly string[],
  assistantParts: readonly string[],
): void {
  const userText = userParts.join("\n").trim();
  if (userText.length === 0) return;
  pairs.push({
    userText,
    assistantText: assistantParts.join("\n").trim(),
  });
}

function conversationImageParts(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  modelId: string,
  correlationId: string | undefined,
): readonly ChatMessageContentPart[] {
  const images = request.attachments.filter((attachment) => attachment.kind === "image");
  if (images.length === 0) return [];
  const authority = request.attachmentAuthority;
  if (authority === undefined || !conversationImageDeliveryAllowed(deps, request, modelId)) {
    throw new ConversationAttachmentStoreError();
  }
  return images.map((attachment): ChatMessageContentPart => {
    const mimeType = normalizeAttachmentMime(attachment.mimeType);
    if (
      mimeType === undefined ||
      classifyAttachmentMime(mimeType) !== "image" ||
      attachment.attachmentRef === undefined ||
      attachment.sha256 === undefined ||
      attachment.id === undefined ||
      !CONTENT_FREE_ATTACHMENT_ID.test(attachment.id)
    ) {
      throw new ConversationAttachmentStoreError();
    }
    const binding = {
      sessionId: authority.sessionId,
      sessionRotationCount: authority.sessionRotationCount,
      projectPath: request.projectPath,
      chatId: request.chatId,
      mimeType,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256,
    };
    const bytes = deps.conversationAttachmentStore?.resolve(
      attachment.attachmentRef,
      binding,
      correlationId,
    );
    if (bytes === undefined) throw new ConversationAttachmentStoreError();
    return {
      type: "image_url",
      image_url: { url: `data:${mimeType};base64,${bytes.toString("base64")}` },
    };
  });
}

function conversationImageDeliveryAllowed(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  modelId: string,
): boolean {
  const authority = request.attachmentAuthority;
  const capability = chatCapability(deps, modelId);
  return (
    request.attachmentIntent === CONVERSATION_IMAGE_DELIVERY_INTENT &&
    authority !== undefined &&
    authority.revalidate() &&
    deps.store.findChatById(request.chatId)?.projectPath === request.projectPath &&
    capability?.kind === "chat" &&
    capability.supportsImageInput &&
    deps.conversationAttachmentStore !== undefined
  );
}

export function assemblyWithConversationImages<Assembly extends GatewayPromptAssembly>(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  modelId: string,
  assembly: Assembly,
  correlationId: string | undefined,
): Assembly {
  const imageParts = conversationImageParts(deps, request, modelId, correlationId);
  if (imageParts.length === 0) return assembly;
  const messages = withGatewayConversationImages(assembly.messages, imageParts);
  return { ...assembly, messages };
}

export function conversationImageDeliveries(
  request: SendDesktopChatRequest,
): readonly { readonly id: string; readonly status: "delivered" }[] {
  return request.attachments.flatMap((attachment) =>
    attachment.kind === "image" &&
    attachment.id !== undefined &&
    CONTENT_FREE_ATTACHMENT_ID.test(attachment.id)
      ? [{ id: attachment.id, status: "delivered" as const }]
      : [],
  );
}

function canonicalTurnSaliencePairs(
  request: CanonicalTurnMemoryRequest,
): readonly CanonicalTurnSaliencePair[] {
  const pairs: CanonicalTurnSaliencePair[] = [];
  let userParts: string[] = [];
  let assistantParts: string[] = [];
  for (const message of request.messages) {
    if (message.role === "user") {
      pushCanonicalTurnSaliencePair(pairs, userParts, assistantParts);
      userParts = [message.content];
      assistantParts = [];
    } else if (userParts.length > 0) {
      assistantParts.push(message.content);
    }
  }
  pushCanonicalTurnSaliencePair(pairs, userParts, assistantParts);
  return pairs;
}

// The stored row of the person's turn, so a fact learned from a canonical turn names its source like
// any other learned fact. A committed id the caller passes wins: a repeated sentence has many rows.
function sourceMessageOf(
  deps: UiHandlerDeps,
  request: CanonicalTurnMemoryRequest,
  content: string,
  conversationId: string,
): { readonly sourceMessageId?: string } {
  const users = request.messages.filter((message) => message.role === "user");
  if (request.sourceMessageId !== undefined && users.length === 1) {
    return { sourceMessageId: request.sourceMessageId };
  }
  const messages = deps.store.listMessages(conversationId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const row = messages[index];
    if (row?.role === "user" && row.content === content) return { sourceMessageId: row.id };
  }
  return {};
}

function markCanonicalTurnForLearning(
  deps: UiHandlerDeps,
  request: CanonicalTurnMemoryRequest,
  context: ConversationMemoryRuntimeContext | undefined,
  correlationId: string,
): void {
  if (context === undefined) return;
  for (const pair of canonicalTurnSaliencePairs(request)) {
    const { sourceMessageId } = sourceMessageOf(
      deps,
      request,
      pair.userText,
      context.conversationId,
    );
    markCommittedTurnForLearning(deps, { ...request, sourceMessageId }, context, correlationId);
  }
}

export function runPostCommitCanonicalTurnMemorySideEffects(
  deps: UiHandlerDeps,
  request: CanonicalTurnMemoryRequest,
  context: ConversationMemoryRuntimeContext | undefined,
  memory: ConversationMemoryResultWire | undefined,
  assistantText: string,
  correlationId: string,
): void {
  if (memory !== undefined) {
    runPostCommitMemoryEffect(deps, correlationId, "grounded.memory.answer-use", () => {
      recordConversationMemoryUse(deps, memory, assistantText, context);
    });
  }
  runPostCommitMemoryEffect(deps, correlationId, "grounded.memory.salience", () => {
    markCanonicalTurnForLearning(deps, request, context, correlationId);
  });
}

export async function buildCanonicalTurnMemoryResult(
  deps: UiHandlerDeps,
  request: CanonicalTurnMemoryRequest,
  memoryContext: ConversationMemoryRuntimeContext | undefined,
  options: {
    readonly retrievalContent?: string | undefined;
    readonly precomputedMemory?: ConversationMemoryResultWire | undefined;
    readonly correlationId?: string | undefined;
  } = {},
): Promise<ConversationMemoryResultWire | undefined> {
  if (request.memory === undefined) {
    return undefined;
  }
  if (memoryContext === undefined) {
    return emptyMemoryResult(false);
  }
  // Grounded Q&A supplies only the user's question here so the assistant's newly generated answer
  // cannot bias memory recall for the same turn.
  const content = options.retrievalContent ?? canonicalTurnCombinedText(request.messages);
  const memory = await answerMemoryResult(deps, request.memory, options.precomputedMemory, () =>
    buildMemoryResult(canonicalTurnAsSendRequest(request, content), deps, memoryContext),
  );
  const actions = await collectCanonicalTurnLocalMemoryActions(
    deps,
    request,
    memoryContext,
    options.correlationId ?? UNKNOWN_CORRELATION_ID,
  );
  return { ...memory, actions };
}

async function parseDesktopChatRegenerate(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal: AbortSignal,
): Promise<ParsedDesktopChatRegenerate | RouteResult> {
  const modelPicksAtSend = chatModelPicks(deps);
  const body = await readJsonObject(ctx.req, signal);
  if (isRouteResult(body)) return body;
  const request = regenerateRequestFromBody(body, ctx, deps, modelPicksAtSend);
  if (isRouteResult(request)) return request;
  const normalizedProjectPath = normalizeDesktopProjectPath(request.projectPath, deps);
  if (isRouteResult(normalizedProjectPath)) return normalizedProjectPath;
  const chat = findChat(deps, normalizedProjectPath, request.chatId);
  if (chat === undefined) return { status: 404, body: errorBody("NOT_FOUND", "Chat not found.") };
  return { request, chat };
}

function regenerationScopeFailure(
  chat: Chat,
  modelId: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult | undefined {
  if (!hasGroundingScope(chat) && activeGitChangeScope(chat) === undefined) return undefined;
  logChatRejection(
    "chat.regeneration.rejected",
    correlationId,
    modelId,
    deps,
    409,
    "grounding-scope",
  );
  return groundedRegenerateResult();
}

/** The turn must be the latest one a person sees and the latest one the model is given. */
function storedRegenerableTurn(
  deps: UiHandlerDeps,
  chatId: string,
  assistantMessageId: string,
): ReturnType<typeof latestRegenerableTurn> {
  const visibleTurn = latestRegenerableTurn(deps.store.listMessages(chatId), assistantMessageId);
  if (isRouteResult(visibleTurn)) return visibleTurn;
  return latestRegenerableTurn(
    deps.store.listGatewayMessages(chatId, "", CHAT_HISTORY_READ_LIMIT),
    assistantMessageId,
  );
}

function prepareDesktopChatRegenerateRequest(
  request: RegenerateDesktopChatRequest,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): PreparedDesktopChatRegenerate | RouteResult {
  const normalizedProjectPath = normalizeDesktopProjectPath(request.projectPath, deps);
  if (isRouteResult(normalizedProjectPath)) return normalizedProjectPath;
  const chat = findChat(deps, normalizedProjectPath, request.chatId);
  if (chat === undefined) return { status: 404, body: errorBody("NOT_FOUND", "Chat not found.") };
  const closed = chatClosedResult(chat);
  if (closed !== undefined) return closed;
  const modelId = request.modelId ?? chat.selectedModel;
  const scopeFailure = regenerationScopeFailure(chat, modelId, deps, correlationId);
  if (scopeFailure !== undefined) return scopeFailure;
  const invalidModel = invalidRegenerationModelResult(modelId, deps, correlationId);
  if (invalidModel !== undefined) return invalidModel;
  const executionAdmission = captureGatewayGeneration(deps);
  const turn = storedRegenerableTurn(deps, chat.id, request.assistantMessageId);
  if (isRouteResult(turn)) return turn;
  const memoryRequest = regenerateTurnRequest(deps, request, turn);
  const unsupported = regeneratedPayloadFailure(memoryRequest, modelId, deps, correlationId);
  if (unsupported !== undefined) return unsupported;
  const memoryContext = resolveDesktopMemoryContext(deps, memoryRequest, normalizedProjectPath);
  if (isRouteResult(memoryContext)) return memoryContext;
  return { request, chat, modelId, turn, memoryRequest, memoryContext, executionAdmission };
}

// The model may have been changed since the question was asked: one that cannot read its image is
// refused by name, never given the question without it.
function regeneratedPayloadFailure(
  request: SendDesktopChatRequest,
  modelId: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult | undefined {
  const validation = validateConversationPayload({
    modelId,
    modelCapabilities: modelCapabilityRegistry(deps),
    attachments: request.attachments,
    documentContext: request.documentContext,
  });
  if (validation.ok) return undefined;
  logRegenerationAttachmentRefusal(deps, modelId, 400, "attachments-unsupported", correlationId);
  return { status: 400, body: errorBody(validation.code, validation.message) };
}

function invalidRegenerationModelResult(
  modelId: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): RouteResult | undefined {
  const invalidModel = invalidChatModelResult(modelId, deps);
  if (invalidModel === undefined) return undefined;
  if (chatExecutionRejectionReason(invalidModel) === "readiness") {
    logChatRejection(
      "chat.regeneration.rejected",
      correlationId,
      modelId,
      deps,
      invalidModel.status,
    );
  }
  return invalidModel;
}

function captureGatewayGeneration(deps: UiHandlerDeps): DesktopChatExecutionAdmission {
  return { gatewayConfigGeneration: deps.gatewayConfig?.generation() };
}

function resolveRegenerateMemory(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatRegenerate,
  signal: AbortSignal,
): Promise<ConversationMemoryResultWire> {
  const { memoryRequest, memoryContext } = prepared;
  return memoryContext === undefined
    ? Promise.resolve(emptyMemoryResult(false))
    : buildMemoryResult(memoryRequest, deps, memoryContext, signal);
}

async function buildRegenerateContext(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatRegenerate,
  memory: ConversationMemoryResultWire,
  correlationId: string | undefined,
  signal: AbortSignal,
): Promise<{
  readonly messages: readonly GatewayConversationMessage[];
  readonly maxOutputTokens?: number;
  readonly memory: ConversationMemoryResultWire;
  readonly documentDeliveries: readonly ConversationDocumentDeliveryWire[];
}> {
  const { modelId, turn, memoryRequest } = prepared;
  const executionRequest = await prepareDesktopChatPrompt(
    deps,
    memoryRequest,
    modelId,
    prepared.executionAdmission,
    signal,
    correlationId,
    { operation: "chat.regeneration.rejected", userMessageId: turn.user.id },
  );
  // The assembly admits the memory and narrows it to what the prompt carries: the answer's memory
  // comes only from it (#4698 review).
  const assembly = assemblyWithConversationImages(
    deps,
    executionRequest,
    modelId,
    buildRegenerateGatewayAssembly(
      deps,
      executionRequest,
      memory,
      modelId,
      turn.beforeAssistant,
      correlationId,
    ),
    correlationId,
  );
  return {
    messages: assembly.messages,
    ...gatewayAssemblyOutputAllocation(assembly),
    memory: assembly.memory,
    documentDeliveries: assembly.documentDeliveries,
  };
}

function validateRegenerateCommit(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatRegenerate,
): ChatMessage | RouteResult {
  const current = latestRegenerableTurn(
    deps.store.listMessages(prepared.chat.id),
    prepared.turn.assistant.id,
  );
  if (isRouteResult(current)) return current;
  if (
    current.assistant.responseVersion !== prepared.turn.assistant.responseVersion ||
    current.assistant.content !== prepared.turn.assistant.content ||
    current.assistant.timestamp !== prepared.turn.assistant.timestamp
  ) {
    return {
      status: 409,
      body: errorBody(
        "NOT_APPLIABLE",
        "Assistant response changed while regeneration was in progress.",
      ),
    };
  }
  return current.assistant;
}

function statesCutAnswer(message: ChatMessage | undefined): boolean {
  return message?.toolTranscript?.cutAnswers !== undefined;
}

// The turn message as it reads now, whenever it states or just withdrew a cut answer.
function cutRecordMessage(
  deps: UiHandlerDeps,
  id: string,
  statedBefore: boolean,
): readonly ChatMessage[] {
  const stored = deps.store.findMessageById(id);
  return stored !== undefined && (statedBefore || statesCutAnswer(stored)) ? [stored] : [];
}

function createKeptResponseVersion(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatRegenerate,
  assistantId: string,
  kept: { readonly answer: KeptChatAnswer; readonly correlationId: string },
): ChatMessage {
  const mark = (): void => {
    markCutAnswer(deps, prepared.turn.user.id, kept.answer, kept.correlationId);
  };
  // A cut answer is marked before it is written. A finished one withdraws an old record only once
  // it is written: a version that is refused must leave the stored answer marked.
  if (kept.answer.cut !== undefined) mark();
  const version = deps.store.createAssistantResponseVersion(
    assistantId,
    kept.answer.content,
    Date.now(),
  );
  // The version is written by now. A withdrawal that fails leaves it marked, which claims too
  // little and never too much, so the turn does not fail for it.
  if (kept.answer.cut === undefined) {
    try {
      mark();
    } catch (error) {
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId: kept.correlationId,
          operation: "chat.regeneration.cut-record",
          source: "chat.regeneration.post-commit",
          error,
          redact: (message) => String(deps.redactor(message)),
        }),
      );
    }
  }
  return version;
}

function commitRegeneratedChatTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatRegenerate,
  delivered: {
    readonly memory: ConversationMemoryResultWire;
    readonly response: NormalizedResponse;
    readonly documentDeliveries: readonly ConversationDocumentDeliveryWire[];
    readonly correlationId: string | undefined;
  },
): RouteResult {
  const { memory, response } = delivered;
  const { chat, modelId, memoryRequest } = prepared;
  const answer = keptChatAnswer(deps, response, modelId);
  const redactedContent = answer.content;
  const currentAssistant = validateRegenerateCommit(deps, prepared);
  if (isRouteResult(currentAssistant)) return currentAssistant;
  const statedBefore = statesCutAnswer(deps.store.findMessageById(prepared.turn.user.id));
  const assistantMessage = createKeptResponseVersion(deps, prepared, currentAssistant.id, {
    answer,
    correlationId: delivered.correlationId ?? UNKNOWN_CORRELATION_ID,
  });
  const updatedChat = commitChatAfterTurn(
    deps,
    chat,
    memoryRequest,
    modelId,
    delivered.correlationId,
  );
  // The replacement answer's memory use counts like any committed answer's (#4698 review): the
  // same guarded post-commit effect, on the memory it was actually sent.
  runPostCommitMemoryEffect(
    deps,
    delivered.correlationId ?? UNKNOWN_CORRELATION_ID,
    "chat.regeneration.memory.answer-use",
    () => {
      recordConversationMemoryUse(deps, memory, redactedContent, prepared.memoryContext);
    },
  );
  return {
    status: 200,
    body: {
      chat: updatedChat,
      messages: browserChatMessages([
        assistantMessage,
        ...cutRecordMessage(deps, prepared.turn.user.id, statedBefore),
      ]),
      usage: response.usage,
      memory: { ...memory, actions: [] },
      ...turnDeliveryReceipts(memoryRequest, delivered.documentDeliveries),
    },
  };
}

// One regeneration attempt: plans the prompt from the CURRENT context profile and calls the model.
// Re-run as a whole when the provider's overflow answer taught Keiko the deployment's real window.
async function assembleAndCallRegeneration(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatRegenerate,
  memory: ConversationMemoryResultWire,
  signal: AbortSignal,
  correlationId: string | undefined,
): Promise<
  | {
      readonly response: NormalizedResponse;
      readonly memory: ConversationMemoryResultWire;
      readonly documentDeliveries: readonly ConversationDocumentDeliveryWire[];
    }
  | RouteResult
> {
  const { modelId, executionAdmission } = prepared;
  const {
    messages,
    maxOutputTokens,
    memory: admittedMemory,
    documentDeliveries,
  } = await buildRegenerateContext(deps, prepared, memory, correlationId, signal);
  if (requestSignalAborted(signal)) return requestCancelledResult();
  const model = bufferedModelAtProviderBoundary(
    deps,
    modelId,
    executionAdmission,
    correlationId,
    "chat.regeneration.rejected",
  );
  if (isRouteResult(model)) return model;
  const response = await withMarkdownSkillAdmission(
    model,
    deps.store.markdownSkills,
    prepared.turn.user.id,
    deps.markdownSkillAuthority,
  ).call(
    protectMemoryPromptRequest(deps, admittedMemory, {
      modelId,
      messages,
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      stream: false,
      logContext: { correlationId },
      reasoningScope: `chat:${prepared.chat.id}`,
    }),
    signal,
  );
  return { response, memory: memoryAsDelivered(deps, admittedMemory), documentDeliveries };
}

async function persistRegeneratedChatTurn(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatRegenerate,
  signal: AbortSignal,
  correlationId: string | undefined,
  httpRequest: IncomingMessage,
): Promise<RouteResult> {
  const { modelId } = prepared;
  const releaseSession = beginAppSessionOperation(deps, httpRequest, signal, {
    correlationId,
    surface: "desktop-chat",
  });
  try {
    const memory = await resolveRegenerateMemory(deps, prepared, signal);
    const response = await withAdoptedContextWindowRetry(
      deps,
      { modelId, surface: "chat-buffered", correlationId },
      () => assembleAndCallRegeneration(deps, prepared, memory, signal, correlationId),
    );
    if (isRouteResult(response)) return response;
    if (requestSignalAborted(signal)) return requestCancelledResult();
    return commitRegeneratedChatTurn(deps, prepared, { ...response, correlationId });
  } catch (error) {
    if (signal.aborted) return requestCancelledResult();
    const refused = desktopChatErrorResult(error, deps, correlationId);
    if (error instanceof ConversationAttachmentStoreError)
      logRegenerationAttachmentRefusal(
        deps,
        modelId,
        refused.status,
        "attachments-unavailable",
        correlationId,
      );
    return refused;
  } finally {
    releaseSession();
  }
}

function logRegenerationAttachmentRefusal(
  deps: UiHandlerDeps,
  modelId: string,
  status: number,
  reason: "attachments-unavailable" | "attachments-unsupported",
  correlationId: string | undefined,
): void {
  logChatRejection("chat.regeneration.rejected", correlationId, modelId, deps, status, reason);
}

function regenerationSessionEnded(ctx: RouteContext, deps: UiHandlerDeps): RouteResult | undefined {
  return chatTurnBrowserSessionEnded(
    ctx.req,
    deps,
    ctx.correlationId,
    "POST /api/desktop/chat/regenerate",
  );
}

export async function handleRegenerateDesktopChat(
  ctx: RouteContext,
  requestDeps: UiHandlerDeps,
): Promise<RouteResult> {
  const deps = chatTurnRequestDeps(requestDeps, ctx);
  const cancellation = createRequestCancellation(ctx, "desktop regeneration cancelled");
  try {
    const prepared = await parseDesktopChatRegenerate(ctx, deps, cancellation.signal);
    if (cancellation.signal.aborted) return requestCancelledResult();
    if (isRouteResult(prepared)) return prepared;
    const result = await runSerializedChatTurn(
      deps,
      prepared.request.chatId,
      cancellation.signal,
      async () => {
        await raceAbort(
          awaitInitializedConversationReadiness(
            deps,
            prepared.request.modelId ?? prepared.chat.selectedModel,
            ctx.correlationId,
          ),
          cancellation.signal,
        );
        const current = prepareDesktopChatRegenerateRequest(
          prepared.request,
          deps,
          ctx.correlationId,
        );
        const sessionEnded = regenerationSessionEnded(ctx, deps);
        if (sessionEnded !== undefined) return sessionEnded;
        return isRouteResult(current)
          ? current
          : persistRegeneratedChatTurn(
              deps,
              current,
              cancellation.signal,
              ctx.correlationId,
              ctx.req,
            );
      },
      cancellation.controller,
      ctx.correlationId,
    );
    return interruptedChatResponse(result, cancellation.signal, deps, ctx);
  } finally {
    cancellation.dispose();
  }
}
