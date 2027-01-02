import { chatExecutionTime, releaseChatExecutionTime } from "./ask-human/execution-clock.js";
import { ASK_HUMAN_CHAT_TOOL_ID } from "./ask-human/chat-catalog.js";
import { retireFinishedChatInformation } from "./ask-human/chat-lifecycle.js";
import type { ProductAskHuman } from "./ask-human/product.js";
import { bindWithAskHuman, withAskHumanProjection } from "./ask-human/chat-supplement.js";
import {
  KEIKO_INVENTORY_CALL_ID_PREFIX,
  KNOWLEDGE_DOCUMENTS_TOOL_ID,
  keikoInventoryCallIds,
} from "@oscharko-dev/keiko-contracts/runtime/knowledge-turn-coverage";
import { chatToolSelectionFits, offeredDefinitions } from "./chat-tool-schema-selection.js";
import { JIRA_MUTATION_OPERATIONS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { jiraOperationForTool } from "./atlassian/jiraProviderComposition.js";
import {
  captureCatalogBinding,
  gatewayToolDefinitions,
  ToolCatalogError,
} from "@oscharko-dev/keiko-tool-catalog";
import {
  deriveContextProfileFromCapability,
  effectiveContextWindow,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { chatKnowledgeScopes } from "./requirement-inventory.js";
import { randomUUID } from "node:crypto";
import { createCatalogToolBinder } from "./tool-catalog/catalogToolDispatch.js";
import { createCodingToolInvocationRegistry } from "./coding-runtime/codingToolInvocationRegistry.js";
import type { CodingToolInvocationRegistry } from "./coding-runtime/codingToolInvocationRegistry.js";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { processServerLogSink } from "./process-log-sink.js";
import {
  recordJiraCatalogSelection,
  recordJiraCatalogSelectionRefused,
  type RefusedSelectionParts,
} from "./atlassian/jiraCatalogSelectionActivity.js";
import {
  defaultServerDiagnosticSink,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import {
  batchDraftDecision,
  JIRA_DRAFT_BATCH_TOOL_ID,
  JIRA_DRAFT_TOOL_ID,
  type BatchDraftSkipReason,
} from "./chat-tool-batch-draft.js";
import {
  acceptChatToolReadGrant,
  waitForChatToolWriteConsent,
  refreshChatToolWriteApproval,
  hasPendingJiraApproval,
  hasJiraApprovalClaimContext,
  type ChatToolApprovalContext,
} from "./chat-tool-approvals.js";
import type {
  ChatToolReadGrantView,
  ChatToolWriteApprovalView,
  ChatMessage as GatewayMessage,
  RunCounters,
  ToolDefinition,
} from "@oscharko-dev/keiko-contracts";
import type {
  CatalogConsumerPort,
  CatalogToolBinderInput,
  CatalogToolBudgetPort,
  CatalogConsumer,
  CatalogToolBinder,
  OfferedToolSet,
} from "./tool-catalog/catalogToolPorts.js";
import { gatewayMessagesForToolExchange, MAX_CONTEXT_MESSAGES } from "./conversation-gateway.js";
import { jiraDraftCondensedRows } from "./atlassian/jiraDraftModelData.js";
import { parseJiraDraft } from "@oscharko-dev/keiko-connectors";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { ProviderEmptyAnswerError } from "@oscharko-dev/keiko-security/errors/gateway";
import { createHarnessCatalogBudget, type ModelPort } from "@oscharko-dev/keiko-harness";
import type { HarnessLimits } from "@oscharko-dev/keiko-contracts/runtime/harness";
import type { ChatToolAuthorityEnvelope } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { chatToolTurnLimits } from "./chat-tool-turn-budget.js";
import { assistantAnswerCut } from "./assistant-response.js";
import { chatTurnDeadlineSignal, isChatTurnDeadlineReason } from "./chat-tool-turn-deadline.js";
import {
  chatToolTurnEnd,
  chatToolTurnEndReason,
  chatToolTurnHoldsWrite,
  chatToolTurnOnlyRead,
  chatToolTurnPartialAnswer,
  recordChatToolTurnContextFitted,
  recordChatToolTurnResultCondensed,
  recordChatToolTurnCorrected,
  recordChatToolBatchDraftOffer,
  recordChatToolTurnEnded,
  type ChatToolTurnCancelReason,
  type ChatToolTurnEndReason,
} from "./chat-tool-turn-ending.js";
import {
  CHAT_TURN_JIRA_AUTHENTICATION_FAILED,
  onChatScopeInterruption,
  type ChatGenerationInterruption,
} from "./chat-turn-serializer.js";
import {
  groundedToolAttemptConfirmation,
  groundedNestedToolCallRelease,
} from "./grounded-answer.js";
import { withNestedCallerAdmission } from "./chat-tool-nested-admission.js";
import { fitToolContinuation, fitToolRoundOutput } from "./chat-tool-continuation-fit.js";
import {
  announcedCreateCorrection,
  announcedCreateCount,
  unsupportedApprovalClaimCount,
  unsupportedApprovalCorrection,
  correctionRoundOffersTools,
  toolCallAsTextCorrection,
  toolCallsWrittenAsText,
} from "./chat-tool-announced-create.js";
import {
  omittedReportFindingKeys,
  rawReportKeyCorrection,
  rawReportKeys,
  reportCoverageCorrection,
  reportCoverageMismatches,
  reportEvidenceLines,
  reportFindingCorrection,
  reportDownloadMissing,
  reportDownloadCorrection,
  unsupportedIssueKeyCorrection,
  unsupportedIssueKeys,
} from "./chat-tool-report-coverage.js";
import {
  findConfiguredCapability,
  ContextOverflowError,
  CallerAttemptAdmissionError,
  GatewayError,
  GatewayToolCatalogError,
  toolCallingConfigurationFingerprint,
  type ModelProviderConfig,
  type GatewayCallRequest,
  type NormalizedResponse,
  type GatewayStreamChunk,
  ProviderOutputExhaustedError,
} from "@oscharko-dev/keiko-model-gateway";
import {
  isToolCallingVerificationFresh,
  type ToolCallingVerification,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import {
  isChatToolBatchProgress,
  type ChatClaimNotice,
  type ChatToolBatchProgress,
  type ChatToolExchange,
  type ChatToolTurnEnd,
  type ChatCutAnswerReason,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ToolConsumerContext } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import {
  createKnowledgeRetrievalTurn,
  knowledgeCitationReadout,
  type KnowledgeCitationReadout,
} from "./knowledge-retrieval-turn.js";
import type {
  CatalogJsonObject,
  ToolResultEnvelope,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ChatMessage } from "./store/index.js";
import {
  chatToolExchangeReservation,
  chatToolTranscriptAdmits,
} from "./store/chatToolTranscript.js";
import type { UiHandlerDeps } from "./deps.js";
import type { ManagedProviderCatalog } from "./tool-catalog/managedProviderCatalog.js";
import type { ConnectedFolderToolWindow } from "./connectedFolderTool.js";
import { requireNoJiraPodRefusal } from "./chat-jira-pod-refusal.js";
import { CatalogDispatchFault, requireDispatch } from "./tool-catalog/catalogToolErrors.js";
import { isGatewayAdmissionRefusal } from "./grounded-gateway-error-status.js";
import {
  knowledgeTurnCoverage,
  knowledgeCoverageCorrection,
  logKnowledgeCoverage,
} from "./chat-tool-knowledge-coverage.js";
import {
  ConversationModelNotReadyError,
  type ToolCallingReadinessReason,
} from "./conversation-readiness-error.js";
import { logConversationAdmission } from "./conversation-readiness-log.js";
import type { AcceptedJiraChatTurn } from "./atlassian/jiraChatAuthority.js";
import { jiraMutationToolId } from "@oscharko-dev/keiko-connectors/jira-mutation-tool-id";
import {
  isJiraTextWrite,
  latestCitationLabels,
  recordJiraCitationMarkers,
  resolveJiraCitationMarkers,
  unambiguousCitationLabels,
} from "./atlassian/jiraCitationMarkers.js";

import {
  withGitHubProjection,
  bindWithGitHub,
  withoutWritesAfterGitHub,
} from "./github/chatCatalogComposition.js";
import { gitHubChatGuidance } from "./github/chatCatalogRuntime.js";
import type { GitHubPublicationAction } from "./github/chatReviews.js";

const TOOL_TURN_RULES =
  "When the user requests an operation supported by an offered tool, invoke the matching tool. If the Chat's mode requires an action approval, Keiko presents the approval control and waits for the decision before the effect; asking for permission in prose does not replace it. Invoke modifying tools only when the user has actually requested that change. Server authority, mode, approval and budget checks remain binding.";
const TOOL_TURN_INSTRUCTION: GatewayMessage = {
  role: "system",
  content: TOOL_TURN_RULES,
};

function chatToolInstructions(
  primary: string | undefined,
  github: ChatToolTurnOptions<ToolConsumerContext>["deps"]["chatGitHubSupplement"],
): GatewayMessage {
  const guidance = [
    primary,
    github === undefined ? undefined : gitHubChatGuidance(github.reviewLanguage),
    github?.active()?.context.reviews?.guidance(),
  ]
    .filter((entry) => entry !== undefined)
    .join(" ");
  return guidance.length === 0
    ? TOOL_TURN_INSTRUCTION
    : { role: "system", content: `${TOOL_TURN_RULES} ${guidance}` };
}

type AnswerCorrectionLog =
  | {
      readonly correctionKind: "knowledge-coverage";
      readonly pendingKnowledgePageCount: number;
    }
  | {
      readonly correctionKind: "report-omission";
      readonly omittedFindingCount: number;
    }
  | {
      readonly correctionKind: "report-coverage";
      readonly mismatchedRequirementCount: number;
    }
  | {
      readonly correctionKind: "unsupported-issue-key";
      readonly unsupportedKeyCount: number;
    }
  | {
      readonly correctionKind: "raw-report-key";
      readonly rawReportKeyCount: number;
    }
  | {
      readonly correctionKind:
        | "announced-create"
        | "tool-call-as-text"
        | "approval-not-requested"
        | "report-download-missing";
      readonly announcementCount: number;
    };

// Local estimates are not provider counts; the margin keeps the gateway's exact admission and its
// one context-window retry as the authority.
const CONTINUATION_WINDOW_SHARE = 0.8;

/**
 * A runtime observation as this turn's prompt carries it: its call id by position instead of the
 * stored random id, so the runtime prefix sent this turn is byte-identical to the previous turn's
 * and the provider can reuse it. Stored ids, call identity and replayed history are unchanged.
 */
function promptStableRuntimeMessages(
  messages: readonly GatewayMessage[],
  position: number,
): GatewayMessage[] {
  const id = `runtime-${String(position)}`;
  return messages.map((entry) => ({
    ...entry,
    ...(entry.toolCalls === undefined
      ? {}
      : { toolCalls: entry.toolCalls.map((call) => ({ ...call, id })) }),
    ...(entry.toolCallId === undefined ? {} : { toolCallId: id }),
  }));
}

/** Refuses a turn that needs tools when its model has no current tool-calling proof (#4321). */
export function requireChatToolModel(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
  correlationId: string,
): void {
  const readinessFailure = chatModelToolReadiness(deps, modelId);
  if (readinessFailure === undefined) return;
  const generation = deps.gatewayConfig?.generation();
  logConversationAdmission(
    "observation-unavailable",
    correlationId,
    generation,
    generation,
    readinessFailure,
  );
  throw new ConversationModelNotReadyError("tool-calling", readinessFailure);
}

/** Catalogs must be resolved before minting so a failed preparation retains no authority. */
export function mintAndBoundChatTurn<
  Authority extends { readonly ok: true; readonly envelope: ChatToolAuthorityEnvelope },
>(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
  message: ChatMessage,
  correlationId: string,
  mint: (turn: AcceptedJiraChatTurn) => Authority | { readonly ok: false },
  signals: readonly AbortSignal[],
): { readonly authority: Authority; readonly signal: AbortSignal } {
  requireChatToolModel(deps, modelId, correlationId);
  requireDispatch(
    signals.every((signal) => !signal.aborted),
    "denied",
    "authority-invalid",
  );
  const authority = mint({
    chatId: message.chatId,
    userMessageId: message.id,
    startedAtMs: message.timestamp,
    nowMs: Date.now(),
    correlationId,
  });
  // A Jira Pod that cannot serve this Chat says so; every other refusal stays the generic one.
  requireNoJiraPodRefusal(authority);
  requireDispatch(authority.ok, "denied", "authority-invalid");
  const remaining = Date.parse(authority.envelope.expiresAt) - Date.now();
  requireDispatch(remaining > 0, "denied", "authority-expired");
  return { authority, signal: AbortSignal.any([...signals, chatTurnDeadlineSignal(remaining)]) };
}
/**
 * Whether a turn's answer reports a change tool's outcome (#4292). A change Keiko did not send
 * counts too: a re-run whose 370 issues all already existed in Jira dispatched nothing, and the
 * citation repair that followed regenerated its two-sentence report for 150 seconds.
 */
export function transcriptReportsToolAction(exchanges: readonly ChatToolExchange[]): boolean {
  return exchanges.some((exchange) => exchange.mutationOutcome !== undefined);
}
type ModelAttempt = NonNullable<GatewayCallRequest["attemptAdmission"]>;
type ChatRoundCatalog = Pick<ManagedProviderCatalog<CatalogConsumer>, "catalog" | "projection">;
function turnCatalog(
  managed: ChatRoundCatalog,
  deps: Pick<UiHandlerDeps, "chatGitHubSupplement" | "chatAskHumanSupplement">,
): ChatRoundCatalog {
  return withAskHumanProjection(
    withGitHubProjection(managed, deps.chatGitHubSupplement),
    deps.chatAskHumanSupplement,
  );
}

type ChatCatalogBind<Context extends ToolConsumerContext> = (
  context: Context,
  budget: ReturnType<typeof createHarnessCatalogBudget>["port"],
  invocationRegistry: CodingToolInvocationRegistry,
) => CatalogToolBinder;
export interface ChatToolCatalogSelection<Context extends ToolConsumerContext> {
  readonly managed: ChatRoundCatalog;
  readonly bind: ChatCatalogBind<Context>;
  readonly close: () => Promise<void>;
}
export interface ChatToolInvocationPreparationPorts {
  readonly publishHumanInput: (
    view: import("@oscharko-dev/keiko-contracts/runtime/atlassian-connectors").JiraHumanInputView,
  ) => Promise<void>;
  readonly requestReadConsent: (grant: ChatToolReadGrantView) => Promise<void>;
}
export interface ChatToolTurnOptions<Context extends ToolConsumerContext> {
  readonly deps: Pick<
    UiHandlerDeps,
    | "store"
    | "gatewayConfig"
    | "atlassianActionApprovalRegistry"
    | "activityLog"
    | "diagnostics"
    | "chatGitHubSupplement"
    | "chatAskHumanSupplement"
    | "chatAskHumanBrowserCurrent"
  > &
    Partial<Pick<UiHandlerDeps, "redactor">>;
  readonly message: ChatMessage;
  readonly context: Context;
  readonly managed: ChatRoundCatalog;
  readonly correlationId: string;
  /** The accepted Authority Envelope budget; it is the turn's only duration and call bound. */
  readonly budget: ChatToolAuthorityEnvelope["budget"];
  /** Rules shared by every offered tool of a source, said once instead of in each description. */
  readonly guidance?: string;
  readonly githubPublication?: () => GitHubPublicationAction | undefined;
  readonly setGitHubReviewConsent?: NonNullable<
    UiHandlerDeps["chatGitHubSupplement"]
  >["setReviewConsent"];
  readonly setLocalWriteConsent?: NonNullable<
    UiHandlerDeps["chatGitHubSupplement"]
  >["setReviewConsent"];
  readonly bind: ChatCatalogBind<Context>;
  /** Source adapters commit derived write data before approval or dispatch, inside this turn. */
  readonly prepareInvocation?: (
    call: ChatToolExchange["call"],
    actionId: string,
    ports: ChatToolInvocationPreparationPorts,
  ) => Promise<{ readonly sourceDigest?: string } | undefined>;
  /** Release private per-call material after outcome retention, including pre-dispatch refusal. */
  readonly finalizeInvocation?: (actionId: string) => void;
  /** Await private lifetime cleanup when this turn ends, retaining it across adopted retries. */
  readonly finalizeTurn?: () => Promise<void>;
  readonly askHumanOwner?: ProductAskHuman;
  readonly selectTools?: (
    identities: readonly string[],
  ) => Promise<ChatToolCatalogSelection<Context>>;
}
export function chatModelSupportsTools(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
): boolean {
  return chatModelToolReadiness(deps, modelId) === undefined;
}

/** One reason owner for both source-turn admission and the legacy boolean capability view. */
export function chatModelToolReadiness(
  deps: Pick<UiHandlerDeps, "gatewayConfig">,
  modelId: string,
): ToolCallingReadinessReason | undefined {
  const config = deps.gatewayConfig?.current();
  if (config === undefined) return "unverified";
  const provider = config.providers.find((candidate) => candidate.modelId === modelId);
  const capability = findConfiguredCapability(config, modelId);
  if (provider === undefined || capability === undefined) return "unverified";
  if (capability.kind !== "chat") return "unsupported";
  const proofFailure = toolCallingProofFailure(capability.toolCallingVerification, provider);
  if (proofFailure !== undefined) return proofFailure;
  // Parsing withdraws the effective flag when proof expires; it must not hide that proof's cause.
  return capability.toolCalling ? undefined : "unsupported";
}

function toolCallingProofFailure(
  verification: ToolCallingVerification | undefined,
  provider: ModelProviderConfig,
): ToolCallingReadinessReason | undefined {
  if (verification?.status === "unsupported") return "unsupported";
  if (verification?.status !== "verified") return "unverified";
  if (verification.configurationFingerprint !== toolCallingConfigurationFingerprint(provider))
    return "configuration-changed";
  const checkedAt = Date.parse(verification.checkedAt);
  const nowMs = Date.now();
  if (!Number.isFinite(checkedAt) || checkedAt > nowMs) return "unverified";
  return isToolCallingVerificationFresh(verification, { nowMs }) ? undefined : "stale";
}

function boundArguments(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function publicToolCall(call: NormalizedResponse["toolCalls"][number]): ChatToolExchange["call"] {
  return {
    id: call.id,
    name: call.name,
    arguments: call.arguments,
  };
}

function usableModelObservation(
  exchange: ChatToolExchange,
  origin: "runtime" | undefined,
): boolean {
  return (
    origin !== "runtime" &&
    exchange.result?.status === "completed" &&
    exchange.result.data !== null &&
    exchange.result.toolRef?.canonicalId !== ASK_HUMAN_CHAT_TOOL_ID &&
    (exchange.mutationOutcome === undefined || exchange.mutationOutcome === "succeeded")
  );
}

/** Shared bounded tool loop; provider adapters own authority, consent and mutation settlement. */
interface ActiveDraftProgress {
  readonly actionId: string;
  invocationId?: string;
  snapshot?: () => CatalogJsonObject;
}
function interruptedDraftProgress(
  progress: ActiveDraftProgress,
  result: ToolResultEnvelope,
  mutationOutcome: ChatToolExchange["mutationOutcome"],
): CatalogJsonObject | undefined {
  return result.data === null &&
    progress.snapshot !== undefined &&
    progress.invocationId === result.invocationId &&
    mutationOutcome !== undefined &&
    mutationOutcome !== "not-dispatched"
    ? progress.snapshot()
    : undefined;
}
function startedOperationBinding(
  invocation: NonNullable<NormalizedResponse["toolCalls"][number]["invocation"]>,
): NonNullable<ReturnType<typeof jiraOperationForTool>>["binding"] | undefined {
  const operation = JIRA_MUTATION_OPERATIONS.find(
    (name) => invocation.toolRef.canonicalId === jiraMutationToolId(name),
  );
  if (operation === undefined) return undefined;
  const contract = jiraOperationForTool(operation);
  requireDispatch(
    contract?.declaration.descriptor.toolRef.contractVersion === invocation.toolRef.contractVersion,
    "invalid",
    "invalid-arguments",
  );
  return contract.binding;
}
/** Model calls a nested batch leaves to the turn's final answer and citation repair rounds. */
const ANSWER_ROUND_MODEL_CALL_RESERVE = 3;
/** The one running draft batch call; its throttle key is the last progress it published. */
interface ActiveBatchProgress {
  readonly callId: string;
  publishedKey?: string;
}
/** Turn-owned progress or cleanup failure: the existing body-free server diagnostic boundary. */
function reportTurnFailure(
  options: Pick<ChatToolTurnOptions<ToolConsumerContext>, "deps" | "correlationId">,
  error: unknown,
  operation:
    | "chat.tool-turn.batch-progress"
    | "chat.tool-turn.selection-release"
    | "chat.tool-turn.claim-notice"
    | "chat.tool-turn.turn-end"
    | "chat.tool-turn.context-elision"
    | "chat.tool-turn.state-unreadable"
    | "chat.tool-turn.finalize" = "chat.tool-turn.batch-progress",
): void {
  const { deps, correlationId } = options;
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation,
      source: "chat-tool-turn",
      error,
      redact: (text): string => {
        const redacted = deps.redactor?.(text);
        return typeof redacted === "string" ? redacted : text;
      },
    }),
  );
}

export abstract class ChatToolTurn<Context extends ToolConsumerContext = ToolConsumerContext> {
  private readonly counters: RunCounters = {
    iterations: 0,
    modelCalls: 0,
    toolCalls: 0,
    commandExecutions: 0,
    failureAttempts: 0,
    browserNavigations: 0,
  };
  protected readonly context: Context;
  private readonly budget: ReturnType<typeof createHarnessCatalogBudget>;
  private bound: CatalogToolBinder | undefined;
  private managed: ChatRoundCatalog;
  private readonly invocationRegistry = createCodingToolInvocationRegistry({ now: Date.now });
  private readonly retrievalTurn = createKnowledgeRetrievalTurn();
  private selectedCatalog: ChatToolCatalogSelection<Context> | undefined;
  /** Identities of the latest settled additional selection, which the next describe replaces. */
  private jiraSelection: readonly string[] = [];
  private pendingCatalog:
    (ChatToolCatalogSelection<Context> & { readonly binder: CatalogToolBinder }) | undefined;
  private preparedCatalog:
    | (ChatToolCatalogSelection<Context> & {
        readonly binder: CatalogToolBinder;
        readonly requestId: string;
        readonly identities: readonly string[];
      })
    | undefined;
  private activeSelectionRequestId: string | undefined;
  private activeRequest: GatewayCallRequest | undefined;
  private roundDefinitions: readonly ToolDefinition[] = [];
  private inventoryPreparation: Promise<void> | undefined;
  private readonly continuation: GatewayMessage[] = [];
  private readonly runtimeContext: GatewayMessage[] = [];
  private currentToolResponse: NormalizedResponse | undefined;
  private readonly settledExchanges: ChatToolExchange[] = [];
  /** Only server-dispatched inventory reads qualify as incidental; aliases and ids prove nothing. */
  private readonly incidentalKnowledgeReadCallIds = new Set<string>();
  private usableObservation = false;
  /** One active serial dispatch, retired before any later turn can reuse its private snapshot. */
  private activeDraftProgress: ActiveDraftProgress | undefined;
  /** The draft batch call being dispatched; only it may report progress. */
  private activeBatchProgress: ActiveBatchProgress | undefined;
  /** Progress publications in order; a publication failure is diagnosed, never thrown at the batch. */
  private batchPublication: Promise<void> = Promise.resolve();
  /** Batch calls whose approval offer was decided; a batch earns at most one. */
  private readonly offeredBatchCalls = new Set<string>();
  private readonly callIds = new Set<string>();
  private citationLabels: ReadonlyMap<number, string> | undefined;
  /** The marker namespace of the evidence pack the turn's current synthesis actually sent. */
  private evidenceSources: ReadonlyMap<number, string> | undefined;
  private notify: ((message: ChatMessage) => void | Promise<void>) | undefined;
  /** The turn's own envelope refused a model attempt; the caller's caps are not this turn's. */
  private envelopeRefusedAttempt = false;
  /** The transcript-built answer of a turn that ended early; it may outlive the turn's signal. */
  private endedAnswer: NormalizedResponse | undefined;
  /** A change of the Chat's scope ended the turn, and its answer names the writes it made. */
  private scopeChangeEnded = false;
  private scopeInterruption: ChatGenerationInterruption | undefined;
  private readonly abortController = new AbortController();
  /** The turn ended: nothing it logs or answers afterwards may describe it again. */
  private finished = false;
  private endingRecorded = false;
  private readonly finishedListeners: (() => void)[] = [];
  private promptTokens = 0;
  private completionTokens = 0;
  private activeModelId: string | undefined;
  private activeModel: ModelPort | undefined;
  private activeAttemptAdmission: GatewayCallRequest["attemptAdmission"];
  private readonly nestedModelConfirmations = new WeakMap<NormalizedResponse, () => void>();
  private readonly limits: HarnessLimits;
  private elidedResults = 0;
  /** Worst-case bytes of the calls started and not yet settled, by call id. */
  private readonly inFlightTranscriptBytes = new Map<string, number>();
  private readonly instruction: GatewayMessage;
  private toolDefinitions: readonly ToolDefinition[];
  private readonly baseManaged: ChatRoundCatalog;
  /** The correction the next round carries after the gateway's own correction was rejected too. */
  private correction: GatewayMessage | undefined;
  /** A correction about a claimed action is answered without any tool: it can never write. */
  private correctionWithoutTools = false;
  /** The claimed actions a correction round was asked about (#4355). */
  private claimedKinds: readonly (
    "announced-create" | "tool-call-as-text" | "approval-not-requested" | "report-download-missing"
  )[] = [];
  /** The text the claim detection saw: the person's words and what the turn already held. */
  private claimContext: readonly string[] = [];
  /** The same bounded history the UI shows, read only when an approval claim needs checking. */
  private approvalHistory: readonly ChatMessage[] | undefined;
  /** The turn corrected a rejected call and no round has dispatched a tool call since. */
  private correctedSinceProgress = false;
  /** The first admission of a correction round follows an attempt the turn could not use. */
  private correctionAdmissionPending = false;
  /** The answer that left out listed report findings; it stands if the corrected round fails. */
  private uncorrectedAnswer: NormalizedResponse | undefined;
  /** Transcript exchanges when that answer was given; any later exchange makes it stale. */
  private uncorrectedExchangeCount = 0;
  protected constructor(private readonly options: ChatToolTurnOptions<Context>) {
    this.baseManaged = turnCatalog(options.managed, options.deps);
    this.managed = this.baseManaged;
    this.toolDefinitions = gatewayToolDefinitions(
      this.managed.catalog,
      this.managed.projection.profile,
    );
    this.instruction = chatToolInstructions(options.guidance, options.deps.chatGitHubSupplement);
    this.installWriteConsent();
    this.context = {
      ...options.context,
      signal: AbortSignal.any([options.context.signal, this.abortController.signal]),
      selectJiraOperations: this.selectJiraOperations,
      selectedJiraOperations: (): readonly string[] => this.jiraSelection,
      jiraDiscoveryResultFits: this.jiraDiscoveryResultFits,
      ...this.turnReadouts(),
      retainDraftProgress: (
        actionId: string,
        invocationId: string,
        snapshot: () => CatalogJsonObject,
      ): void => {
        this.retainDraftProgress(actionId, invocationId, snapshot);
      },
      reportBatchProgress: (progress: ChatToolBatchProgress): void => {
        this.reportBatchProgress(progress);
      },
      remainingModelCalls: (): number => this.remainingNestedModelCalls(),
      confirmModelOperation: (response: NormalizedResponse): void => {
        const confirm = this.nestedModelConfirmations.get(response);
        this.nestedModelConfirmations.delete(response);
        confirm?.();
      },
      meterModel: (_model: ModelPort): ModelPort => ({
        call: (request, signal): Promise<NormalizedResponse> =>
          this.callNestedModel(request, signal),
      }),
      knowledgeRetrievalTurn: this.retrievalTurn,
    };
    this.limits = chatToolTurnLimits(options.budget);
    this.budget = createHarnessCatalogBudget({
      ...this.context,
      counters: this.counters,
      limits: this.limits,
      now: chatExecutionTime(
        options.askHumanOwner ?? options.deps.chatAskHumanSupplement?.product,
        this.context.runId,
      ),
      deadlineAt: Date.parse(this.context.deadlineAt),
    });
  }
  private retainDraftProgress(
    actionId: string,
    invocationId: string,
    snapshot: () => CatalogJsonObject,
  ): void {
    const active = this.activeDraftProgress;
    requireDispatch(
      active?.actionId === actionId && active.snapshot === undefined,
      "invalid",
      "recovery-required",
    );
    active.invocationId = invocationId;
    active.snapshot = snapshot;
  }
  private async callNestedModel(
    request: GatewayCallRequest,
    signal: AbortSignal,
  ): Promise<NormalizedResponse> {
    // Keep the accepted conversation's readiness/configuration guard as well as its meter.
    const admitted = this.activeModel;
    requireDispatch(admitted !== undefined, "denied", "authority-invalid");
    let confirm: (() => void) | undefined;
    try {
      const response = await admitted.call(
        withNestedCallerAdmission(request, this.activeAttemptAdmission, (reservation) => {
          confirm = groundedToolAttemptConfirmation(reservation);
          return groundedNestedToolCallRelease(reservation);
        }),
        AbortSignal.any([signal, this.context.signal]),
      );
      this.chargeUsage(response);
      if (confirm !== undefined) this.nestedModelConfirmations.set(response, confirm);
      return response;
    } catch (error) {
      // A failed nested call stays spent when its tool publishes the failure as data.
      this.chargeFailedUsage(error);
      throw error;
    }
  }
  private get binder(): CatalogToolBinder {
    this.bound ??= this.options.bind(this.context, this.budget.port, this.invocationRegistry);
    return this.bound;
  }
  private readonly selectJiraOperations = (
    identities: readonly string[],
    result: CatalogJsonObject,
  ): Promise<void> => this.prepareToolSelection(identities, result);
  private readonly jiraDiscoveryResultFits = (result: CatalogJsonObject): boolean =>
    this.activeRequest !== undefined &&
    this.selectionFits(this.activeRequest, this.roundDefinitions, result);
  /** Compile and admit a candidate without replacing the current round's immutable offer. */
  private async prepareToolSelection(
    identities: readonly string[],
    result: CatalogJsonObject,
  ): Promise<void> {
    const request = this.activeRequest;
    const requestId = this.activeSelectionRequestId;
    requireDispatch(
      this.options.selectTools !== undefined && request !== undefined && requestId !== undefined,
      "failed",
      "handler-unavailable",
    );
    const selection = await this.options.selectTools(identities).catch((error: unknown) => {
      this.noteRefusedSelection(error, identities);
      throw error;
    });
    try {
      this.context.signal.throwIfAborted();
      const binder = selection.bind(this.context, this.budget.port, this.invocationRegistry);
      const offered = binder.offer();
      const managed = turnCatalog(selection.managed, this.options.deps);
      this.admitBinding(managed, offered, identities);
      const definitions = gatewayToolDefinitions(managed.catalog, managed.projection.profile);
      const tools = offeredDefinitions(managed, definitions, offered);
      requireDispatch(this.selectionFits(request, tools, result), "denied", "budget-exhausted");
      requireDispatch(this.activeSelectionRequestId === requestId, "cancelled", "parent-cancelled");
      this.preparedCatalog = {
        ...selection,
        managed,
        binder,
        requestId,
        identities: [...identities],
      };
    } catch (error) {
      await selection.close();
      throw error;
    }
  }
  /**
   * The gateway binds every round by capturing catalog, projection and offer with one function.
   * Run that same capture here, so a selection the gateway could not bind is refused with its
   * closed reason and the earlier selection is kept, instead of failing the next round.
   */
  private admitBinding(
    managed: ChatRoundCatalog,
    offered: OfferedToolSet,
    identities: readonly string[],
  ): void {
    try {
      captureCatalogBinding({
        catalog: managed.catalog,
        projection: managed.projection,
        offered,
      });
    } catch (error) {
      this.noteRefusedSelection(error, identities, {
        catalog: managed.catalog,
        projection: managed.projection,
        offered,
      });
      throw error;
    }
  }
  /** A selection refused for its size leaves its counts on the Activity Log; nothing else does. */
  private noteRefusedSelection(
    error: unknown,
    identities: readonly string[],
    parts?: RefusedSelectionParts,
  ): void {
    if (!(error instanceof ToolCatalogError) || error.reason !== "input-bound") return;
    recordJiraCatalogSelectionRefused(processServerLogSink(), {
      correlationId: this.options.correlationId,
      surface: "chat",
      requestedCount: new Set(identities).size,
      ...(parts === undefined ? {} : { parts }),
    });
  }
  private selectionFits(
    request: GatewayCallRequest,
    tools: readonly ToolDefinition[],
    result: CatalogJsonObject,
  ): boolean {
    const config = this.options.deps.gatewayConfig?.current();
    const capability =
      config === undefined ? undefined : findConfiguredCapability(config, request.modelId);
    if (capability?.kind !== "chat") return false;
    return chatToolSelectionFits(
      {
        ...request,
        messages: [
          this.instruction,
          ...this.runtimeContext,
          ...request.messages,
          ...this.continuation,
          { role: "tool", content: JSON.stringify(result) },
        ],
      },
      tools,
      deriveContextProfileFromCapability(capability),
      config?.providers.find((provider) => provider.modelId === request.modelId)
        ?.reasoningHistoryField,
    );
  }
  private async activateToolSelection(): Promise<void> {
    const pending = this.pendingCatalog;
    if (pending === undefined) return;
    this.pendingCatalog = undefined;
    const previous = this.selectedCatalog;
    this.selectedCatalog = pending;
    this.managed = pending.managed;
    this.bound = pending.binder;
    this.toolDefinitions = gatewayToolDefinitions(
      this.managed.catalog,
      this.managed.projection.profile,
    );
    await previous?.close();
  }
  private async releaseToolSelection(): Promise<void> {
    const pending = this.pendingCatalog;
    const selected = this.selectedCatalog;
    const prepared = this.preparedCatalog;
    this.pendingCatalog = undefined;
    this.selectedCatalog = undefined;
    this.preparedCatalog = undefined;
    this.jiraSelection = [];
    if (selected !== undefined) {
      this.managed = this.baseManaged;
      this.bound = undefined;
      this.toolDefinitions = gatewayToolDefinitions(
        this.managed.catalog,
        this.managed.projection.profile,
      );
    }
    await Promise.all([pending?.close(), selected?.close(), prepared?.close()]);
  }
  private async retireInformationRequest(): Promise<void> {
    const { askHumanOwner, deps, message, correlationId } = this.options;
    try {
      await retireFinishedChatInformation(
        askHumanOwner ?? deps.chatAskHumanSupplement?.product,
        {
          surface: "chat",
          scopeId: message.chatId,
          runId: this.context.runId,
          correlationId,
        },
        this.context.signal,
        deps.chatAskHumanBrowserCurrent,
      );
    } catch (error) {
      reportTurnFailure(this.options, error, "chat.tool-turn.finalize");
    }
  }
  private async finalizeTurn(): Promise<void> {
    this.finished = true;
    for (const listener of this.finishedListeners.splice(0)) listener();
    releaseChatExecutionTime(
      this.options.askHumanOwner ?? this.options.deps.chatAskHumanSupplement?.product,
      this.context.runId,
    );
    await this.retireInformationRequest();
    try {
      await this.releaseToolSelection();
    } catch (error) {
      reportTurnFailure(this.options, error, "chat.tool-turn.selection-release");
    }
    // Selection cleanup must not prevent private cleanup; neither may replace the retained outcome.
    try {
      await this.options.finalizeTurn?.();
    } catch (error) {
      reportTurnFailure(this.options, error, "chat.tool-turn.finalize");
    }
  }
  private async settleToolSelection(requestId: string, succeeded: boolean): Promise<void> {
    const prepared = this.preparedCatalog;
    if (prepared?.requestId !== requestId) return;
    this.preparedCatalog = undefined;
    if (!succeeded) {
      await prepared.close();
      return;
    }
    const previous = this.pendingCatalog;
    this.pendingCatalog = prepared;
    recordJiraCatalogSelection(processServerLogSink(), {
      correlationId: this.options.correlationId,
      surface: "chat",
      previous: this.jiraSelection,
      selected: prepared.identities,
    });
    this.jiraSelection = prepared.identities;
    await previous?.close();
  }
  /** The turn's retained authority must still be live; Keiko does not limit tokens (#4346). */
  protected abstract admitAuthorityModelCall(): boolean;
  protected abstract observedMutation(
    call: NormalizedResponse["toolCalls"][number],
    identity: string,
    result: ToolResultEnvelope,
  ): ChatToolExchange["mutationOutcome"];
  protected refreshWriteApproval(callId: string): void {
    refreshChatToolWriteApproval(this.options, callId);
  }
  private approvalContext(signal: AbortSignal): ChatToolApprovalContext {
    return {
      ...this.options,
      signal,
      publish: () => this.publish(),
      writeExchange: (id) => this.writeExchange(id),
    };
  }
  protected waitForReadConsent(grant: ChatToolReadGrantView): Promise<void> {
    return acceptChatToolReadGrant({ ...this.options, publish: () => this.publish() }, grant);
  }
  protected waitForWriteConsent(
    approval: ChatToolWriteApprovalView,
    signal: AbortSignal,
  ): Promise<void> {
    return waitForChatToolWriteConsent(this.approvalContext(signal), approval);
  }

  private installWriteConsent(): void {
    const { deps, setGitHubReviewConsent, setLocalWriteConsent } = this.options;
    const wait = (approval: ChatToolWriteApprovalView, signal: AbortSignal): Promise<void> =>
      this.waitForWriteConsent(approval, signal);
    (setGitHubReviewConsent ?? deps.chatGitHubSupplement?.setReviewConsent)?.(wait);
    setLocalWriteConsent?.(wait);
  }
  protected consentPorts(): {
    readonly requestReadConsent: (
      grant: ChatToolReadGrantView,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly requestWriteConsent: (
      approval: ChatToolWriteApprovalView,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly reviewableWrite: (action: {
      readonly actionId: string;
      readonly argumentsDigest: string;
    }) => boolean;
    readonly draftItemRefs: (action: {
      readonly actionId: string;
      readonly argumentsDigest: string;
    }) => readonly string[] | undefined;
  } {
    return {
      requestReadConsent: (grant) => this.waitForReadConsent(grant),
      requestWriteConsent: (approval, signal) => this.waitForWriteConsent(approval, signal),
      reviewableWrite: (action) => this.reviewableWrite(action),
      draftItemRefs: (action) => this.draftItemRefs(action),
    };
  }
  /** Refs of the persisted draft the human reviews, only while it matches the approved digest. */
  protected draftItemRefs(action: {
    readonly actionId: string;
    readonly argumentsDigest: string;
  }): readonly string[] | undefined {
    const exchange = this.writeExchange(action.actionId);
    if (exchange === undefined || !this.reviewableWrite(action)) return undefined;
    return parseJiraDraft(exchange.call.arguments)?.items.map((item) => item.ref);
  }
  /** Approval must match the actual persisted preview after the store's credential floor. */
  protected reviewableWrite(action: {
    readonly actionId: string;
    readonly argumentsDigest: string;
  }): boolean {
    const exchange = this.writeExchange(action.actionId);
    return (
      exchange !== undefined &&
      sha256Hex(canonicalise(exchange.call.arguments)) === action.argumentsDigest
    );
  }
  private admitModelCall(): boolean {
    return !this.context.signal.aborted && this.admitAuthorityModelCall();
  }
  public onTranscript(listener: (message: ChatMessage) => void | Promise<void>): void {
    this.notify = listener;
  }
  /** Upper bound before the first offer narrows the turn catalog. */
  public initialPromptOverhead(accounting: Parameters<typeof countGatewayPromptTokens>[1]): number {
    const messages = [this.instruction, ...this.runtimeContext, ...this.continuation];
    return (
      countGatewayPromptTokens({ messages, tools: this.toolDefinitions }, accounting) -
      countGatewayPromptTokens({ messages: [] }, accounting)
    );
  }

  public hasUsableObservation(): boolean {
    return this.usableObservation;
  }
  protected async publish(): Promise<void> {
    const message = this.options.deps.store.findMessageById(this.options.message.id);
    if (message !== undefined) await this.notify?.(message);
  }
  protected writeExchange(invocationId: string): ChatToolExchange | undefined {
    const { deps, message } = this.options;
    return deps.store
      .findMessageById(message.id)
      ?.toolTranscript?.exchanges.find(
        (exchange) =>
          sha256Hex(canonicalise({ messageId: message.id, callId: exchange.call.id })) ===
          invocationId,
      );
  }
  private readonly admitAttempt: ModelAttempt = () => {
    if (
      this.endedEarly ||
      this.counters.modelCalls >= this.limits.maxModelCalls ||
      !this.admitModelCall()
    ) {
      this.envelopeRefusedAttempt = true;
      return undefined;
    }
    this.counters.modelCalls++;
    return { settle: (): void => undefined };
  };
  // A tool turn is a multi-round task with settled work behind it: a model that ends a round after
  // reasoning without a tool call or an answer gets the gateway's ONE steered repair instead of
  // ending the whole turn (S09 of epic #4173: Qwen read the field metadata, produced nothing, and
  // the turn ended with no writes). The repair is bounded by the turn's own model-call envelope.
  private requestForAttempt(request: GatewayCallRequest): GatewayCallRequest {
    return {
      ...request,
      answerRepair: "steered",
      attemptAdmission: (input): ReturnType<ModelAttempt> => {
        const existing = request.attemptAdmission?.(this.claimCorrectionAdmission(input));
        if (request.attemptAdmission !== undefined && existing === undefined) return undefined;
        const current = this.admitAttempt(input);
        if (current === undefined) {
          existing?.settle(undefined, false, "none");
          return undefined;
        }
        return {
          ...(existing?.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: existing.maxOutputTokens }),
          settle: (usage, dispatched, state): void => {
            current.settle(usage, dispatched, state);
            existing?.settle(usage, dispatched, state);
          },
        };
      },
    };
  }
  private claimCorrectionAdmission(
    input: Parameters<ModelAttempt>[0],
  ): Parameters<ModelAttempt>[0] {
    if (!this.correctionAdmissionPending) return input;
    this.correctionAdmissionPending = false;
    return { ...input, correctsUnusableAttempt: true };
  }
  private async *meteredStream(
    model: ModelPort,
    request: GatewayCallRequest,
    signal: AbortSignal,
  ): AsyncIterable<GatewayStreamChunk> {
    requireDispatch(model.callStream !== undefined, "invalid", "unsupported-capability");
    const before = this.counters.modelCalls;
    for await (const chunk of model.callStream(
      this.requestForAttempt(request),
      AbortSignal.any([signal, this.context.signal]),
    )) {
      requireDispatch(this.counters.modelCalls > before, "denied", "budget-exhausted");
      yield chunk;
    }
  }

  public meter(model: ModelPort): ModelPort {
    return {
      ...model,
      call: async (request, signal): Promise<NormalizedResponse> => {
        const before = this.counters.modelCalls;
        const response = await model.call(
          this.requestForAttempt(request),
          AbortSignal.any([signal, this.context.signal]),
        );
        requireDispatch(this.counters.modelCalls > before, "denied", "budget-exhausted");
        return response;
      },
      ...(model.callStream === undefined
        ? {}
        : {
            callStream: (request, signal) => this.meteredStream(model, request, signal),
          }),
    };
  }
  /** Persists and publishes a page of the running batch when its counted state changed. */
  private reportBatchProgress(progress: ChatToolBatchProgress): void {
    const active = this.activeBatchProgress;
    requireDispatch(
      active !== undefined && isChatToolBatchProgress(progress),
      "invalid",
      "recovery-required",
    );
    const key = [progress.phase, progress.draftedCount, progress.failedCount].join(":");
    if (active.publishedKey === key) return;
    const { deps, message, correlationId } = this.options;
    try {
      deps.store.updateChatToolTranscript(
        message.id,
        { kind: "progress", callId: active.callId, batchProgress: progress },
        correlationId,
      );
    } catch (error: unknown) {
      // A page that cannot be persisted is dropped; the batch and its next page carry on.
      reportTurnFailure(this.options, error);
      return;
    }
    active.publishedKey = key;
    this.batchPublication = this.batchPublication
      .then(() => this.publish())
      .catch((error: unknown) => {
        reportTurnFailure(this.options, error);
      });
  }
  /** Model calls left for nested work once the turn's own answer rounds are kept. */
  private remainingNestedModelCalls(): number {
    return Math.max(
      0,
      this.limits.maxModelCalls - this.counters.modelCalls - ANSWER_ROUND_MODEL_CALL_RESERVE,
    );
  }

  private async dispatchWithProgress(
    call: NormalizedResponse["toolCalls"][number],
    identity: string,
  ): Promise<{
    outcome: Awaited<ReturnType<CatalogToolBinder["dispatch"]>>;
    progress: ActiveDraftProgress;
  }> {
    const invocation = call.invocation;
    requireDispatch(invocation !== undefined, "invalid", "replay-conflict");
    const progress: ActiveDraftProgress = { actionId: identity };
    this.activeDraftProgress =
      invocation.toolRef.canonicalId === JIRA_DRAFT_TOOL_ID ? progress : undefined;
    this.activeSelectionRequestId = identity;
    this.activeBatchProgress =
      invocation.toolRef.canonicalId === JIRA_DRAFT_BATCH_TOOL_ID ? { callId: call.id } : undefined;
    try {
      const outcome = await this.binder.dispatch(invocation, {
        actionId: identity,
        idempotencyKey: identity,
      });
      return { outcome, progress };
    } finally {
      this.activeDraftProgress = undefined;
      this.activeSelectionRequestId = undefined;
      this.activeBatchProgress = undefined;
      await this.batchPublication;
    }
  }
  private async prepareInvocation(
    call: NormalizedResponse["toolCalls"][number],
    identity: string,
  ): Promise<void> {
    const prepared = await this.options.prepareInvocation?.(publicToolCall(call), identity, {
      requestReadConsent: (grant) => this.waitForReadConsent(grant),
      publishHumanInput: async (view) => {
        this.options.deps.store.updateChatToolTranscript(
          this.options.message.id,
          { kind: "human-input", callId: call.id, view },
          this.options.correlationId,
        );
        await this.publish();
      },
    });
    if (prepared?.sourceDigest === undefined) return;
    const { deps, message, correlationId } = this.options;
    deps.store.updateChatToolTranscript(
      message.id,
      { kind: "write-prepared", callId: call.id, sourceDigest: prepared.sourceDigest },
      correlationId,
    );
    await this.publish();
  }
  private async dispatch(
    call: NormalizedResponse["toolCalls"][number],
    origin?: "runtime",
  ): Promise<void> {
    const { deps, message, correlationId } = this.options;
    const managed = this.managed;
    requireDispatch(
      call.invocation !== undefined && !this.callIds.has(call.id),
      "invalid",
      "replay-conflict",
    );
    this.callIds.add(call.id);
    const identity = sha256Hex(canonicalise({ messageId: message.id, callId: call.id }));
    await this.startExchange(call, call.invocation);
    try {
      await this.prepareInvocation(call, identity);
      const { outcome, progress } = await this.dispatchWithProgress(call, identity);
      requireDispatch(outcome.kind === "settled", "invalid", "recovery-required");
      await this.settleToolSelection(identity, outcome.result.status === "completed");
      this.refreshWriteApproval(call.id);
      const descriptor = managed.catalog.descriptors.find(
        (entry) => entry.toolRef.canonicalId === call.invocation?.toolRef.canonicalId,
      );
      requireDispatch(descriptor !== undefined, "invalid", "recovery-required");
      this.budget.acceptReceipt(outcome.receipt, descriptor);
      const mutationOutcome = this.observedMutation(call, identity, outcome.result);
      const draftProgress = interruptedDraftProgress(progress, outcome.result, mutationOutcome);
      deps.store.updateChatToolTranscript(
        message.id,
        {
          kind: "settled",
          callId: call.id,
          result: outcome.result,
          ...(draftProgress === undefined ? {} : { draftProgress }),
          binding: {
            descriptor,
            projectionDigest: managed.projection.projectionDigest,
          },
          ...(mutationOutcome === undefined ? {} : { mutationOutcome }),
        },
        correlationId,
      );
      this.appendObservedExchange(call.id, origin);
      await this.publish();
    } finally {
      this.inFlightTranscriptBytes.delete(call.id);
      this.options.finalizeInvocation?.(identity);
    }
  }
  private async startExchange(
    call: NormalizedResponse["toolCalls"][number],
    invocation: NonNullable<NormalizedResponse["toolCalls"][number]["invocation"]>,
  ): Promise<void> {
    const { deps, message, correlationId } = this.options;
    const publicCall = publicToolCall(call);
    const operationBinding = startedOperationBinding(invocation);
    this.reserveTranscript(publicCall, invocation.toolRef.canonicalId);
    // Until dispatch takes the call over, a failed write or publish releases its worst case here.
    let started = false;
    try {
      deps.store.updateChatToolTranscript(
        message.id,
        {
          kind: "started",
          call: publicCall,
          ...(operationBinding === undefined ? {} : { operationBinding }),
        },
        correlationId,
      );
      await this.publish();
      started = true;
    } finally {
      if (!started) this.inFlightTranscriptBytes.delete(call.id);
    }
  }
  /**
   * A call whose worst-case exchange no longer fits beside the transcript's stored bytes and the
   * worst case of the calls still in flight ends the turn. A settled call stops holding its worst
   * case: the stored transcript then carries its actual result.
   */
  private reserveTranscript(call: ChatToolExchange["call"], canonicalId: string): void {
    const descriptor = this.managed.catalog.descriptors.find(
      (entry) => entry.toolRef.canonicalId === canonicalId,
    );
    requireDispatch(descriptor !== undefined, "invalid", "recovery-required");
    const stored = this.options.deps.store.chatToolTranscriptSize(this.options.message.id).bytes;
    const held = [...this.inFlightTranscriptBytes.values()].reduce((sum, bytes) => sum + bytes, 0);
    const bytes = chatToolExchangeReservation(call, descriptor);
    requireDispatch(chatToolTranscriptAdmits(stored, held, bytes), "denied", "budget-exhausted");
    this.inFlightTranscriptBytes.set(call.id, bytes);
  }
  private appendObservedExchange(id: string, origin: "runtime" | undefined): void {
    const stored = this.options.deps.store
      .findMessageById(this.options.message.id)
      ?.toolTranscript?.exchanges.find((exchange) => exchange.call.id === id);
    requireDispatch(stored?.result !== undefined, "invalid", "recovery-required");
    const messages = gatewayMessagesForToolExchange(stored);
    this.recordCondensedResult(stored);
    if (origin === "runtime")
      this.runtimeContext.push(
        ...promptStableRuntimeMessages(messages, this.runtimeContext.length),
      );
    else
      this.continuation.push(
        ...(this.currentToolResponse === undefined
          ? messages
          : messages.filter((entry) => entry.role === "tool")),
      );
    this.settledExchanges.push(stored);
    // Only this turn's validated, redacted result actually published to the model is evidence.
    // A successful empty list is useful; a settled denial, failure or missing payload is not.
    if (usableModelObservation(stored, origin)) this.usableObservation = true;
  }

  private recordCondensedResult(stored: ChatToolExchange): void {
    const condensed = jiraDraftCondensedRows(
      stored.result?.toolRef?.canonicalId,
      stored.result?.data,
    );
    if (condensed === undefined) return;
    recordChatToolTurnResultCondensed(processServerLogSink(), {
      correlationId: this.options.correlationId,
      messageId: this.options.message.id,
      ...condensed,
    });
  }

  public async *stream(
    callStream: NonNullable<ModelPort["callStream"]>,
    request: GatewayCallRequest,
    signal: AbortSignal,
    retryFollows?: (error: unknown) => boolean,
  ): AsyncIterable<GatewayStreamChunk> {
    const response = await this.call(
      {
        call: (round, abort): Promise<NormalizedResponse> =>
          collectToolRound(callStream({ ...round, stream: true }, abort)),
      },
      request,
      signal,
      undefined,
      retryFollows,
    );
    // A deadline answer is already built from the stored transcript and admits no further work.
    requireDispatch(
      response === this.endedAnswer || (!signal.aborted && !this.context.signal.aborted),
      "denied",
      "authority-invalid",
    );
    if (response.content.length > 0) yield { type: "delta", token: response.content };
    yield { type: "done", response };
  }

  private admitRound(modelId: string, signal: AbortSignal): void {
    this.requireRoundAdmission(modelId, signal);
    this.counters.iterations++;
  }

  private requireRoundAdmission(modelId: string, signal: AbortSignal): void {
    // A round past the envelope's tool-call budget could only be refused after a model call.
    requireDispatch(
      this.counters.toolCalls < this.limits.maxToolCalls,
      "denied",
      "budget-exhausted",
    );
    requireDispatch(
      !signal.aborted && !this.context.signal.aborted && Date.now() < this.deadlineAtMs,
      "denied",
      "budget-exhausted",
    );
    requireDispatch(
      chatModelSupportsTools(this.options.deps, modelId),
      "denied",
      "authority-invalid",
    );
  }

  public get signal(): AbortSignal {
    return this.context.signal;
  }
  public get deadlineAtMs(): number {
    return Date.parse(this.context.authorityExpiresAt);
  }

  public async call(
    model: ModelPort,
    request: GatewayCallRequest,
    signal: AbortSignal,
    observeRound?: (response: NormalizedResponse) => void,
    retryFollows?: (error: unknown) => boolean,
  ): Promise<NormalizedResponse> {
    if (this.endedEarly)
      throw new CallerAttemptAdmissionError("An ended tool turn cannot start another model call");
    this.activeModelId = request.modelId;
    this.activeModel = model;
    this.activeAttemptAdmission = request.attemptAdmission;
    this.activeRequest = request;
    let keepSelection = false;
    const cancel = (): void => {
      this.abortController.abort(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const { deps, message } = this.options;
    const release = onChatScopeInterruption(deps, message.chatId, (reason) =>
      this.endForScopeChange(reason),
    );
    try {
      return await this.runRounds(model, request, signal, observeRound, retryFollows);
    } catch (error) {
      // The owning window retry keeps this same turn and its settled effects open.
      if (this.retryKeepsTurnOpen(signal) && retryFollows?.(error) === true) {
        keepSelection = true;
        throw error;
      }
      const partial = this.failedAnswer(error, request.modelId, signal);
      if (partial === undefined) throw error;
      return partial;
    } finally {
      release();
      signal.removeEventListener("abort", cancel);
      if (!keepSelection) await this.finalizeTurn();
    }
  }

  /** A refusal belongs to this adopted retry only; ordinary caller refusals keep their contract. */
  public settleRetryFailure(
    error: unknown,
    originalFailure: unknown,
    modelId: string,
    signal: AbortSignal,
  ): NormalizedResponse | undefined {
    if (
      !(originalFailure instanceof ContextOverflowError) ||
      originalFailure.reportedContextWindowTokens === undefined ||
      (!(error instanceof GatewayError) && !(error instanceof CatalogDispatchFault))
    )
      return undefined;
    return this.failedAnswer(
      isGatewayAdmissionRefusal(error) ? originalFailure : error,
      modelId,
      signal,
    );
  }

  private failedAnswer(
    error: unknown,
    modelId: string,
    signal: AbortSignal,
  ): NormalizedResponse | undefined {
    this.clearCorrection();
    if (this.scopeInterruption === CHAT_TURN_JIRA_AUTHENTICATION_FAILED)
      return this.partialAnswer(error, modelId, signal);
    return this.answerBeforeCorrection(signal) ?? this.partialAnswer(error, modelId, signal);
  }

  /**
   * A write the turn made must not vanish behind a bare cancellation when the Chat's mode or sources
   * change: the turn stops at once and answers from its transcript (#4175). A turn with nothing
   * to report stays a cancellation.
   */
  private endForScopeChange(reason?: ChatGenerationInterruption): boolean {
    const { deps, message } = this.options;
    const exchanges = deps.store.findMessageById(message.id)?.toolTranscript?.exchanges ?? [];
    if (this.context.signal.aborted || !chatToolTurnHoldsWrite(exchanges)) return false;
    this.scopeChangeEnded = true;
    this.scopeInterruption = reason;
    this.abortController.abort(reason);
    return true;
  }

  private retryKeepsTurnOpen(signal: AbortSignal): boolean {
    return (
      this.endedAnswer === undefined &&
      this.counters.modelCalls < this.limits.maxModelCalls &&
      this.counters.iterations < this.limits.maxIterations &&
      !signal.aborted &&
      !this.context.signal.aborted &&
      Date.now() < Date.parse(this.context.authorityExpiresAt)
    );
  }

  /** An unreadable store throws here: a turn whose calls are unknown keeps no cut text. */
  private transcriptExchanges(): readonly ChatToolExchange[] {
    const { deps, message } = this.options;
    return deps.store.findMessageById(message.id)?.toolTranscript?.exchanges ?? [];
  }

  private transcriptExchangeCount(): number {
    return this.transcriptExchanges().length;
  }

  private knowledgeAnswer(answer: NormalizedResponse): NormalizedResponse {
    const coverage = knowledgeTurnCoverage(this.settledExchanges, {
      incidentalReadCallIds: [...this.incidentalKnowledgeReadCallIds],
    });
    logKnowledgeCoverage(this.options.correlationId, coverage);
    return answer;
  }

  /**
   * The model's own answer stands when only its completeness correction failed and that round
   * dispatched nothing: it is a better answer than the transcript. After a further dispatch the
   * transcript answer names every effect. A human stop is not replaced.
   */
  private answerBeforeCorrection(signal: AbortSignal): NormalizedResponse | undefined {
    const answer = this.uncorrectedAnswer;
    // The answer no longer describes the turn once the correction round dispatched another call.
    if (answer === undefined || this.transcriptExchangeCount() !== this.uncorrectedExchangeCount)
      return undefined;
    const expired = this.endedByDeadline(signal);
    if ((signal.aborted || this.options.context.signal.aborted) && !expired) return undefined;
    // The correction round failed: the original answer is published unchanged, and a false claim
    // in it is marked in the stored turn.
    this.settleClaimNotice(answer);
    this.endedAnswer = this.knowledgeAnswer(answer);
    return this.endedAnswer;
  }

  private stillClaims(
    kind:
      | "announced-create"
      | "tool-call-as-text"
      | "approval-not-requested"
      | "report-download-missing",
    content: string,
  ): boolean {
    if (kind === "report-download-missing")
      return reportDownloadMissing(this.settledExchanges, this.options.message.content, content);
    if (kind === "approval-not-requested") return this.unsupportedApprovalClaims(content) > 0;
    return kind === "announced-create"
      ? announcedCreateCount(this.settledExchanges, content, this.claimContext) > 0
      : toolCallsWrittenAsText(content) > 0;
  }

  /**
   * The marker describes the turn's FINAL answer (#4355): every final answer states it afresh. It
   * is set while the answer still claims what a correction asked about, and cleared otherwise, so
   * a marker an earlier leg of the same turn stored never outlives the answer it described. The
   * answer text itself stays as the model wrote it. An announced create outranks a tool call
   * written as text, since the person acts on whether an issue exists; a created receipt in the
   * turn never leaves a create claim standing.
   */
  private settleClaimNotice(answer: NormalizedResponse, end?: ChatToolTurnEnd): void {
    const still = this.claimedKinds.filter((kind) => this.stillClaims(kind, answer.content));
    let notice: ChatClaimNotice | undefined;
    if (still.includes("announced-create")) notice = "no-jira-create";
    else if (still.includes("approval-not-requested")) notice = "no-jira-approval";
    else if (still.includes("report-download-missing")) notice = "jira-report-not-generated";
    else if (still.length > 0) notice = "tool-call-not-executed";
    this.storeClaimNotice(notice);
    this.storeTurnEnd(end);
  }

  /**
   * The ending describes the turn's FINAL answer too: an early end states it, and any other final
   * answer clears what an earlier leg of the same turn stored, so the Chat never words an answer
   * as an ending it is not (#4355).
   */
  private storeTurnEnd(end: ChatToolTurnEnd | undefined): void {
    const { deps, message, correlationId } = this.options;
    try {
      const stored = deps.store.findMessageById(message.id)?.toolTranscript?.turnEnd;
      if (JSON.stringify(stored) === JSON.stringify(end)) return;
      deps.store.updateChatToolTranscript(message.id, { kind: "turn-end", end }, correlationId);
    } catch (error: unknown) {
      // The English answer is stored regardless; the missing record only costs the translation.
      reportTurnFailure(this.options, error, "chat.tool-turn.turn-end");
    }
  }

  private storeClaimNotice(notice: ChatClaimNotice | undefined): void {
    const { deps, message, correlationId } = this.options;
    try {
      // Only a change is written: a plain turn never gains a transcript for this.
      if (deps.store.findMessageById(message.id)?.toolTranscript?.claimNotice === notice) return;
      deps.store.updateChatToolTranscript(
        message.id,
        { kind: "claim-notice", notice },
        correlationId,
      );
    } catch (error: unknown) {
      // The answer is still published unchanged; the missing note is a diagnostic, not a failure.
      reportTurnFailure(this.options, error, "chat.tool-turn.claim-notice");
    }
  }

  /**
   * A turn that already settled tool calls and then ends early answers from its own transcript
   * (#4175): the human sees exactly which writes Jira acknowledged. A human stop is not replaced.
   */
  private partialAnswer(
    error: unknown,
    modelId: string,
    signal: AbortSignal,
  ): NormalizedResponse | undefined {
    const { message, correlationId, budget } = this.options;
    const expired = this.endedByDeadline(signal);
    if ((signal.aborted || this.options.context.signal.aborted) && !expired) return undefined;
    const reason = this.endReason(error, expired);
    // Unsettled calls stay in the answer: one may have reached Jira before bookkeeping failed. When
    // the store cannot be read, the exchanges this turn settled still are the receipt (#4355).
    const stored = this.storedExchanges();
    const exchanges = stored.length > 0 ? stored : this.settledExchanges;
    if (reason === undefined || !exchanges.some((exchange) => exchange.result !== undefined))
      return undefined;
    if (!this.endingRecorded) {
      this.endingRecorded = true;
      recordChatToolTurnEnded(processServerLogSink(), {
        correlationId,
        messageId: message.id,
        reason,
        exchanges,
        budget,
      });
    }
    logKnowledgeCoverage(
      correlationId,
      // The stored exchanges include earlier attempts, whose listings this turn did not mint.
      knowledgeTurnCoverage(exchanges, { incidentalReadCallIds: keikoInventoryCallIds(exchanges) }),
    );
    this.endedAnswer = {
      modelId,
      content: chatToolTurnPartialAnswer(exchanges, reason),
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: randomUUID(),
        promptTokens: this.promptTokens,
        completionTokens: this.completionTokens,
        latencyMs: 0,
        costClass: "low",
      },
    };
    this.settleClaimNotice(this.endedAnswer, chatToolTurnEnd(exchanges, reason));
    return this.endedAnswer;
  }

  private endReason(error: unknown, expired: boolean): ChatToolTurnEndReason | undefined {
    if (this.scopeInterruption === CHAT_TURN_JIRA_AUTHENTICATION_FAILED)
      return "authentication-failed";
    if (expired) return "deadline";
    if (this.scopeChangeEnded) return "authority-invalid";
    return chatToolTurnEndReason(error, {
      envelopeRefusedAttempt: this.envelopeRefusedAttempt,
    });
  }

  /** True once a change of the Chat's scope ended this turn; its answer must reach the human. */
  public get answersAfterScopeChange(): boolean {
    return this.scopeChangeEnded;
  }

  /**
   * True while a deadline that expires now would end this turn with its transcript answer: at least
   * one exchange has settled. A caller must deliver that answer, not cancel it (#4175); a deadline
   * with no settled exchange stays a cancellation.
   */
  public get answersAtDeadline(): boolean {
    // What the turn itself settled is known in memory; the stored transcript is read only for
    // exchanges an earlier leg of the same message settled, and a failed read answers "unknown",
    // never a throw inside an abort listener (#4355).
    if (this.settledExchanges.length > 0) return true;
    return this.storedExchanges().some((exchange) => exchange.result !== undefined);
  }

  /**
   * The Activity Log line of a turn that ended without an answer of its own: the closed reason and the
   * counts of what this turn settled in memory. Exactly one line per turn: a finished turn, or one whose
   * ending is already recorded (by the cancellation or by the deadline answer, whichever came first),
   * adds none. Runs inside an abort listener, so it reads no store and never throws.
   */
  public recordEnding(reason: ChatToolTurnCancelReason): void {
    const { message, correlationId, budget } = this.options;
    if (this.finished || this.endingRecorded) return;
    this.endingRecorded = true;
    try {
      recordChatToolTurnEnded(processServerLogSink(), {
        correlationId,
        messageId: message.id,
        reason,
        exchanges: this.settledExchanges,
        budget,
      });
    } catch (error: unknown) {
      reportTurnFailure(this.options, error, "chat.tool-turn.state-unreadable");
    }
  }

  /** Runs `listener` once when the turn finishes; a finished turn runs it at once. */
  public onFinished(listener: () => void): void {
    if (this.finished) listener();
    else this.finishedListeners.push(listener);
  }

  /** Whether this abort reason is this turn's own deadline: identity, never the error's class. */
  public isDeadlineReason(reason: unknown): boolean {
    return isChatTurnDeadlineReason(reason);
  }

  /** The stored transcript's exchanges; unreadable is empty and recorded under the closed diagnostic. */
  private storedExchanges(): readonly ChatToolExchange[] {
    const { deps, message } = this.options;
    try {
      return deps.store.findMessageById(message.id)?.toolTranscript?.exchanges ?? [];
    } catch (error: unknown) {
      reportTurnFailure(this.options, error, "chat.tool-turn.state-unreadable");
      return [];
    }
  }

  /**
   * Whether the deadline is what ended this turn. Every signal that aborted names its cause: the
   * deadline's reason makes it a deadline, any other reason (a stop, a dropped request, a revocation)
   * is that cause, and the first cause to fire is the one the signal carries. Only when nothing was
   * aborted, as when the turn's own budget accounting refused further work, does the clock state
   * whether the deadline passed.
   */
  private endedByDeadline(signal: AbortSignal): boolean {
    const aborted = [signal, this.options.context.signal].filter((candidate) => candidate.aborted);
    if (aborted.length === 0) return Date.now() >= Date.parse(this.context.authorityExpiresAt);
    return aborted.every((candidate) => isChatTurnDeadlineReason(candidate.reason));
  }

  /**
   * True once this turn ran a change tool (a Jira create, edit, comment), whatever its outcome. The
   * answer then reports that action; a citation repair would regenerate it for nothing.
   */
  public get reportsToolAction(): boolean {
    const { deps, message } = this.options;
    return transcriptReportsToolAction(
      deps.store.findMessageById(message.id)?.toolTranscript?.exchanges ?? [],
    );
  }

  /** The figures Keiko computed for a Jira report in this turn, one per line; none without one. */
  public get reportEvidence(): readonly string[] {
    return reportEvidenceLines(this.settledExchanges);
  }

  /** The follow-up search passages of this turn, numbered after the grounded prompt's references. */
  public get knowledgeCitations(): KnowledgeCitationReadout {
    return knowledgeCitationReadout(this.retrievalTurn);
  }

  /** True once the turn answered from its transcript; callers must deliver, not cancel, it. */
  public get endedEarly(): boolean {
    return this.endedAnswer !== undefined;
  }

  /** Settled observations survive catalog cleanup; repair never reopens a tool or effect. */
  public readOnlySynthesisRequest(
    request: GatewayCallRequest,
    publishElision = true,
  ): GatewayCallRequest {
    const callIds = new Set(
      this.continuation
        .filter((message) => message.role === "tool")
        .map((message) => message.toolCallId),
    );
    const observations = this.settledExchanges
      .filter(
        (exchange) => callIds.has(exchange.call.id) && usableModelObservation(exchange, undefined),
      )
      .flatMap(gatewayMessagesForToolExchange);
    const readOnly = {
      ...request,
      toolCatalog: undefined,
      reasoningScope: `chat:${this.options.message.chatId}`,
    };
    return {
      ...readOnly,
      messages: [
        ...request.messages,
        ...this.fittedContinuation(readOnly, [], observations, publishElision),
      ],
    };
  }

  private roundRequest(
    request: GatewayCallRequest,
    offered: ReturnType<CatalogToolBinder["offer"]>,
  ): GatewayCallRequest {
    const managed = this.managed;
    const definitions = offeredDefinitions(managed, this.toolDefinitions, offered);
    this.roundDefinitions = definitions;
    const messages = [this.instruction, ...this.runtimeContext, ...request.messages];
    const round: GatewayCallRequest = {
      ...request,
      stream: false,
      reasoningScope: `chat:${this.options.message.chatId}`,
      messages: [
        ...messages,
        ...this.fittedContinuation({ ...request, messages }, definitions),
        ...(this.correction === undefined ? [] : [this.correction]),
      ],
      toolCatalog: {
        kind: "bound",
        catalog: managed.catalog,
        projection: managed.projection,
        offered,
      },
    };
    if (this.correctionWithoutTools) return { ...round, toolCatalog: undefined };
    return this.fittedRoundOutput(round, offered);
  }
  private fittedRoundOutput(
    request: GatewayCallRequest,
    offered: ReturnType<CatalogToolBinder["offer"]>,
  ): GatewayCallRequest {
    if (this.counters.modelCalls === 0) return request;
    const config = this.options.deps.gatewayConfig?.current();
    const capability =
      config === undefined ? undefined : findConfiguredCapability(config, request.modelId);
    if (capability?.kind !== "chat") return request;
    return fitToolRoundOutput(
      request,
      deriveContextProfileFromCapability(capability),
      offeredDefinitions(this.managed, this.toolDefinitions, offered),
      {
        maxOutputTokens: capability.maxOutputTokens,
        reasoningHistoryField: config?.providers.find(
          (provider) => provider.modelId === request.modelId,
        )?.reasoningHistoryField,
      },
    );
  }
  /** The copy of the continuation sent this round, fitted to the model window (#4175). */
  private fittedContinuation(
    request: GatewayCallRequest,
    tools: readonly ToolDefinition[],
    continuation: readonly GatewayMessage[] = this.continuation,
    publishElision = true,
  ): readonly GatewayMessage[] {
    const config = this.options.deps.gatewayConfig?.current();
    const capability =
      config === undefined ? undefined : findConfiguredCapability(config, request.modelId);
    if (capability?.kind !== "chat") return continuation;
    const output = request.maxOutputTokens ?? capability.maxOutputTokens;
    const profile = deriveContextProfileFromCapability(capability);
    const fixed = countGatewayPromptTokens(
      {
        ...request,
        tools,
        messages: request.messages,
      },
      profile.tokenAccounting,
      {
        contextWindow: profile.maxInputTokens,
        reasoningHistoryField: config?.providers.find(
          (provider) => provider.modelId === request.modelId,
        )?.reasoningHistoryField,
      },
    );
    // The window a surface plans with: the raw `contextWindow` of a model whose window nobody
    // declared is the setup placeholder, and fitting to it elides every earlier result each round.
    const window = effectiveContextWindow(capability);
    const budget = Math.floor((window - output) * CONTINUATION_WINDOW_SHARE);
    const fitted = fitToolContinuation(continuation, this.settledExchanges, budget - fixed);
    this.recordContinuationElision(publishElision, fitted.elidedCount, continuation.length);
    return fitted.messages;
  }

  private recordContinuationElision(
    publish: boolean,
    elidedResultCount: number,
    continuationMessageCount: number,
  ): void {
    if (!publish || elidedResultCount <= this.elidedResults) return;
    this.elidedResults = elidedResultCount;
    recordChatToolTurnContextFitted(processServerLogSink(), {
      correlationId: this.options.correlationId,
      messageId: this.options.message.id,
      elidedResultCount,
      continuationMessageCount,
    });
    this.storeContextElision(elidedResultCount);
  }

  /**
   * Trimming the conversation to the model's window is shown, never silent (owner decision
   * 2026-11-24): the answer carries how many older tool results reached the model only as a summary.
   */
  private storeContextElision(elidedResultCount: number): void {
    const { deps, message, correlationId } = this.options;
    try {
      deps.store.updateChatToolTranscript(
        message.id,
        { kind: "context-elision", elision: { elidedResultCount } },
        correlationId,
      );
    } catch (error: unknown) {
      // The answer is still published unchanged; the missing note is a diagnostic, not a failure.
      reportTurnFailure(this.options, error, "chat.tool-turn.context-elision");
    }
  }

  /** A bounded source-membership receipt, through the same offered catalog and authority as reads. */
  private async prepareKnowledgeInventory(): Promise<void> {
    const { deps, message } = this.options;
    const managed = this.managed;
    if (chatKnowledgeScopes(deps.store.findChatById(message.chatId)).length === 0) return;
    const tool = managed.projection.tools.find(
      (entry) => entry.toolRef.canonicalId === KNOWLEDGE_DOCUMENTS_TOOL_ID,
    );
    requireDispatch(tool !== undefined, "failed", "handler-unavailable");
    const offered = this.binder.offerTool(tool.toolRef);
    const args = { view: "inventory" };
    const callId = `${KEIKO_INVENTORY_CALL_ID_PREFIX}${randomUUID()}`;
    this.incidentalKnowledgeReadCallIds.add(callId);
    await this.dispatch(
      {
        id: callId,
        name: tool.alias,
        arguments: args,
        invocation: {
          kind: "bound",
          toolRef: tool.toolRef,
          projectionDigest: managed.projection.projectionDigest,
          offerId: offered.offerId,
          arguments: args,
        },
      },
      "runtime",
    );
  }

  /**
   * A clean draft batch ends in Keiko's own `jira.draft` call for exactly the staged draft, so the
   * human meets the existing write approval instead of waiting for the model to ask. The call is
   * dispatched like any other: mode, approval, authority, budget and idempotency all still apply,
   * and its result reaches the model's next round like a model-issued one.
   */
  private offerBatchDrafts(calls: NormalizedResponse["toolCalls"]): Promise<void> {
    return this.settleToolCalls(calls, (call) => this.offerBatchDraft(call));
  }
  private async offerBatchDraft(call: NormalizedResponse["toolCalls"][number]): Promise<void> {
    const canonicalId = call.invocation?.toolRef.canonicalId;
    if (canonicalId === undefined || canonicalId !== JIRA_DRAFT_BATCH_TOOL_ID) return;
    if (this.offeredBatchCalls.has(call.id)) return;
    this.offeredBatchCalls.add(call.id);
    if (this.batchOfferEnded()) {
      this.recordBatchDraftOffer("turn-ended");
      return;
    }
    const stored = this.options.deps.store
      .findMessageById(this.options.message.id)
      ?.toolTranscript?.exchanges.find((exchange) => exchange.call.id === call.id);
    if (stored === undefined) {
      this.recordBatchDraftOffer("no-stored-result");
      return;
    }
    const decision = batchDraftDecision(stored);
    if (decision.kind === "skip") this.recordBatchDraftOffer(decision.reason);
    else await this.dispatchBatchDraft(decision);
  }
  /** One receipt settles before the next call; callback continuation retains no growing chain. */
  private settleToolCalls(
    calls: NormalizedResponse["toolCalls"],
    settle: (call: NormalizedResponse["toolCalls"][number]) => Promise<void>,
  ): Promise<void> {
    const remaining = calls.values();
    return new Promise<void>((resolve, reject) => {
      const next = (): void => {
        const call = remaining.next();
        if (call.done) {
          resolve();
          return;
        }
        // A flat chain: a synchronous throw in settle becomes a rejection that reaches the caller.
        void Promise.resolve(call.value).then(settle).then(next, reject);
      };
      next();
    });
  }
  /** A cancelled, early-ended or scope-changed turn never gets a draft offered on its behalf. */
  private batchOfferEnded(): boolean {
    return this.context.signal.aborted || this.endedEarly || this.scopeChangeEnded;
  }
  private recordBatchDraftOffer(decision: "dispatched" | BatchDraftSkipReason): void {
    recordChatToolBatchDraftOffer(processServerLogSink(), {
      correlationId: this.options.correlationId,
      messageId: this.options.message.id,
      decision,
    });
  }
  private async dispatchBatchDraft(draft: {
    readonly draftId: string;
    readonly draftDigest: string;
  }): Promise<void> {
    if (this.batchOfferEnded()) {
      this.recordBatchDraftOffer("turn-ended");
      return;
    }
    const tool = this.options.managed.projection.tools.find(
      (entry) => entry.toolRef.canonicalId === JIRA_DRAFT_TOOL_ID,
    );
    if (tool === undefined || this.counters.toolCalls >= this.limits.maxToolCalls) {
      this.recordBatchDraftOffer(tool === undefined ? "not-offered" : "budget-exhausted");
      return;
    }
    this.recordBatchDraftOffer("dispatched");
    const args = { draftId: draft.draftId, draftDigest: draft.draftDigest };
    await this.dispatch({
      id: `runtime-draft-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      name: tool.alias,
      arguments: args,
      invocation: {
        kind: "bound",
        toolRef: tool.toolRef,
        projectionDigest: this.options.managed.projection.projectionDigest,
        offerId: this.binder.offerTool(tool.toolRef).offerId,
        arguments: args,
      },
    });
  }

  private async runGitHubPublication(
    request: GatewayCallRequest,
  ): Promise<NormalizedResponse | undefined> {
    const { options } = this;
    const action =
      options.githubPublication?.() ??
      options.deps.chatGitHubSupplement?.active()?.context.reviews?.publication?.();
    if (action === undefined) return undefined;
    const content =
      action.kind === "message" ? action.content : await this.dispatchGitHubPublication(action);
    return {
      modelId: request.modelId,
      content,
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: randomUUID(),
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: 0,
        costClass: "low",
      },
    };
  }

  private async dispatchGitHubPublication({
    choice,
    language,
  }: Extract<GitHubPublicationAction, { readonly kind: "submit" }>): Promise<string> {
    const { projection } = this.managed;
    const tool = projection.tools.find(
      ({ toolRef }) => toolRef.canonicalId === "keiko.github.submit.review",
    );
    if (tool === undefined || this.counters.toolCalls >= this.limits.maxToolCalls)
      return language === "de"
        ? "Die Veröffentlichung ist gerade nicht verfügbar. Öffne den Entwurf erneut."
        : "Publishing is unavailable right now. Open the draft again.";
    const args = { ...choice };
    await this.dispatch(
      {
        id: `runtime-github-review-${randomUUID()}`,
        name: tool.alias,
        arguments: args,
        invocation: {
          kind: "bound",
          toolRef: tool.toolRef,
          projectionDigest: projection.projectionDigest,
          offerId: this.binder.offerTool(tool.toolRef).offerId,
          arguments: args,
        },
      },
      "runtime",
    );
    return language === "de"
      ? "Das Ergebnis steht auf der Review-Karte."
      : "The review card shows the result.";
  }

  private async runRounds(
    model: ModelPort,
    request: GatewayCallRequest,
    signal: AbortSignal,
    observeRound?: (response: NormalizedResponse) => void,
    retryFollows?: (error: unknown) => boolean,
  ): Promise<NormalizedResponse> {
    this.requireRoundAdmission(request.modelId, signal);
    const publication = await this.runGitHubPublication(request);
    if (publication !== undefined) return publication;
    this.inventoryPreparation ??= this.prepareKnowledgeInventory().catch((error: unknown) => {
      this.inventoryPreparation = undefined;
      throw error;
    });
    await this.inventoryPreparation;
    return new Promise<NormalizedResponse>((resolve, reject) => {
      // Only this completion promise spans rounds; next never returns the next round's promise.
      const next = (): void => {
        void Promise.resolve()
          .then(() => this.runRound(model, request, signal, observeRound, retryFollows))
          .then((answer) => {
            if (answer === undefined) next();
            else resolve(answer);
          }, reject);
      };
      next();
    });
  }
  /** Admission, model usage and every tool receipt of this round precede the next round. */
  private async runRound(
    model: ModelPort,
    request: GatewayCallRequest,
    signal: AbortSignal,
    observeRound?: (response: NormalizedResponse) => void,
    retryFollows?: (error: unknown) => boolean,
  ): Promise<NormalizedResponse | undefined> {
    requireDispatch(
      this.counters.iterations < this.limits.maxIterations,
      "denied",
      "budget-exhausted",
    );
    this.admitRound(request.modelId, signal);
    const offered = this.binder.offer();
    const round = this.roundRequest(request, offered);
    const response = await this.callRound(model, round, signal, retryFollows);
    if (response === undefined) return undefined;
    observeRound?.(response);
    this.chargeUsage(response);
    if (response.toolCalls.length === 0) {
      // Check synthesis while the turn can still answer from its settled exchanges.
      const cut = this.answerCut(response, request.modelId);
      const answer: NormalizedResponse = {
        ...response,
        usage: {
          ...response.usage,
          promptTokens: this.promptTokens,
          completionTokens: this.completionTokens,
        },
      };
      // A cut answer is kept as it is: a correction round cannot complete it.
      if (cut !== undefined) this.detectClaims(answer, request);
      else if (this.correctAnswer(answer, request)) return undefined;
      this.settleClaimNotice(answer);
      return this.knowledgeAnswer(answer);
    }
    requireDispatch(
      response.toolCalls.length <= this.limits.maxToolCalls - this.counters.toolCalls,
      "denied",
      "budget-exhausted",
    );
    const prepared = this.withCitationSources(response);
    this.retainToolResponse(request.modelId, prepared);
    await this.settleToolCalls(prepared.toolCalls, (call) => this.dispatch(call));
    await this.activateToolSelection();
    this.currentToolResponse = undefined;
    await this.offerBatchDrafts(prepared.toolCalls);
    this.correctedSinceProgress = false;
    return undefined;
  }

  /**
   * A cut answer is kept unless the turn has something better to show. Once a call may have written,
   * the turn answers from its receipts (#4355), and a cut correction leaves the finished answer
   * standing; both are refused here with the true reason. A turn that only read keeps its text.
   */
  private answerCut(
    response: NormalizedResponse,
    modelId: string,
  ): ChatCutAnswerReason | undefined {
    const cut = assistantAnswerCut(response, modelId);
    if (
      cut !== undefined &&
      (this.uncorrectedAnswer !== undefined || !chatToolTurnOnlyRead(this.transcriptExchanges()))
    )
      throw new ProviderOutputExhaustedError(modelId);
    return cut;
  }

  /** What the turn's tools may read of it: the model it runs on and the sources `[n]` designates. */
  private turnReadouts(): {
    readonly knowledgeReviewModelId: () => string | undefined;
    readonly citationSources: () => ReadonlyMap<number, string>;
  } {
    return {
      knowledgeReviewModelId: (): string | undefined => this.activeModelId,
      citationSources: (): ReadonlyMap<number, string> => this.currentCitationLabels(),
    };
  }

  /**
   * Binds the `[n]` namespace of this turn to the evidence pack its synthesis sent, so a marker in
   * Jira text names that pack's source and never an earlier answer's of the same number.
   */
  bindEvidenceSources(sources: ReadonlyMap<number, string>): void {
    this.evidenceSources = sources;
  }

  /**
   * The sources the model's `[n]` markers designate: the current turn's evidence pack when it sent
   * one, otherwise the chat's latest grounded answer where no older answer defines the same number
   * differently. The same numeral of another turn is never a match, and an ambiguous one is left.
   */
  private currentCitationLabels(): ReadonlyMap<number, string> {
    if (this.evidenceSources !== undefined) return this.evidenceSources;
    const { deps, message } = this.options;
    if (this.citationLabels === undefined) {
      const messages = deps.store.listMessages(message.chatId);
      this.citationLabels = unambiguousCitationLabels(
        messages,
        message.id,
        latestCitationLabels(messages, message.id),
      );
    }
    return this.citationLabels;
  }

  /**
   * Jira text written from a grounded answer names its sources instead of copying the answer's
   * `[n]` markers (#4173 AC2). The rewrite happens before the call is recorded, reviewed or bound
   * to an approval, so the human approves exactly the text Jira receives.
   */
  private withCitationSources(response: NormalizedResponse): NormalizedResponse {
    const writes = response.toolCalls.filter((call) =>
      isJiraTextWrite(call.invocation?.toolRef.canonicalId),
    );
    if (writes.length === 0) return response;
    const { deps, correlationId } = this.options;
    const labels = this.currentCitationLabels();
    const counts = {
      callCount: writes.length,
      labelCount: labels.size,
      resolvedCount: 0,
      unresolvedCount: 0,
      markdownDescriptionCount: 0,
      unscannedTextCount: 0,
    };
    const toolCalls = response.toolCalls.map((call) => {
      if (call.invocation === undefined || !writes.includes(call)) return call;
      const rewrite = resolveJiraCitationMarkers(call.arguments, labels);
      counts.resolvedCount += rewrite.resolvedCount;
      counts.unresolvedCount += rewrite.unresolvedCount;
      counts.markdownDescriptionCount += rewrite.markdownDescriptionCount;
      counts.unscannedTextCount += rewrite.unscannedTextCount;
      const bound = boundArguments(call.invocation.arguments);
      // The shown and the dispatched arguments change together or not at all.
      if (rewrite.arguments === call.arguments || bound === undefined) return call;
      const invocation = {
        ...call.invocation,
        arguments: resolveJiraCitationMarkers(bound, labels).arguments as CatalogJsonObject,
      };
      return { ...call, arguments: rewrite.arguments, invocation };
    });
    recordJiraCitationMarkers(deps.activityLog, correlationId, counts);
    return { ...response, toolCalls };
  }

  private retainToolResponse(modelId: string, response: NormalizedResponse): void {
    const provider = this.options.deps.gatewayConfig
      ?.current()
      ?.providers.find((entry) => entry.modelId === modelId);
    if (provider?.reasoningHistory === undefined) return;
    this.currentToolResponse = response;
    this.continuation.push({
      role: "assistant",
      content: response.content,
      toolCalls: response.toolCalls,
    });
  }

  /** A failed physical call is charged here only when this turn consumes its failure. */
  private chargeFailedUsage(error: unknown): void {
    if (!(error instanceof GatewayError)) return;
    this.promptTokens += error.partialUsage?.promptTokens ?? 0;
    this.completionTokens += error.partialUsage?.completionTokens ?? 0;
  }

  /** Every round's usage, including attempts the gateway discarded, counts against the turn. */
  private chargeUsage(response: NormalizedResponse): void {
    this.promptTokens +=
      response.usage.promptTokens + (response.discardedAttemptUsage?.promptTokens ?? 0);
    this.completionTokens +=
      response.usage.completionTokens + (response.discardedAttemptUsage?.completionTokens ?? 0);
  }

  /**
   * An answer Keiko can check against its own tool results gets ONE further round carrying a fixed
   * correction: an answer that leaves out issues the turn's `jira.report` finding pages list (S11 of
   * epic #4173), one that gives a requirement other issues than its requirement pages state (S12),
   * or one that names issue keys of the turn's Jira projects no tool result and no
   * message shows (S01: an answer claimed a key after three refused creates). The model writes the
   * answer; Keiko only checks it. The round stays inside the Authority Envelope; a second answer
   * stands, and a failed round falls back to the first answer.
   */
  private correctAnswer(answer: NormalizedResponse, request: GatewayCallRequest): boolean {
    if (this.uncorrectedAnswer !== undefined) return false;
    if (this.counters.iterations >= this.limits.maxIterations) return false;
    const correction = this.answerCorrection(answer, request);
    if (correction === undefined) return false;
    // The claim check of every later answer reads the text the first detection saw.
    this.claimContext = this.detectionContext(request);
    this.uncorrectedAnswer = answer;
    this.uncorrectedExchangeCount = this.transcriptExchangeCount();
    this.continuation.push({ role: "assistant", content: answer.content });
    this.correction = { role: "system", content: correction.content };
    const kinds = correction.logs.map((log) => log.correctionKind);
    this.correctionWithoutTools = !correctionRoundOffersTools(kinds);
    this.claimedKinds = claimKinds(correction.logs);
    for (const log of correction.logs)
      recordChatToolTurnCorrected(processServerLogSink(), {
        correlationId: this.options.correlationId,
        messageId: this.options.message.id,
        settledExchangeCount: this.settledExchanges.length,
        ...log,
      });
    return true;
  }

  /** The same claim check for an answer no correction round follows: it is only marked. */
  private detectClaims(answer: NormalizedResponse, request: GatewayCallRequest): void {
    const correction = this.answerCorrection(answer, request);
    if (correction === undefined) return;
    this.claimContext = this.detectionContext(request);
    this.claimedKinds = claimKinds(correction.logs);
  }

  /** What the person and the turn already said: a key named there is not a claimed creation. */
  private detectionContext(request: GatewayCallRequest): readonly string[] {
    return [...request.messages, ...this.continuation].map((message) => message.content);
  }

  private unsupportedApprovalClaims(content: string): number {
    const { deps, message, correlationId } = this.options;
    const chat = deps.store.findChatById(message.chatId);
    const count = unsupportedApprovalClaimCount(
      this.settledExchanges,
      content,
      Date.now(),
      chat?.jiraPodBinding !== undefined,
    );
    if (count === 0 || chat === undefined) return count;
    const history = (this.approvalHistory ??= deps.store.listMessages(
      chat.id,
      MAX_CONTEXT_MESSAGES * 2,
    ));
    const jiraContext =
      chat.jiraPodBinding !== undefined &&
      hasJiraApprovalClaimContext(message.content, previousUserMessage(history, message.id));
    if (
      unsupportedApprovalClaimCount(this.settledExchanges, content, Date.now(), jiraContext) === 0
    )
      return 0;
    const exchanges = history.flatMap((stored) => stored.toolTranscript?.exchanges ?? []);
    return hasPendingJiraApproval(
      chat,
      exchanges,
      deps.atlassianActionApprovalRegistry,
      correlationId,
    )
      ? 0
      : count;
  }

  private reportDownloadCorrections(
    content: string,
  ): readonly { readonly content: string; readonly log: AnswerCorrectionLog }[] {
    const offered = this.managed.projection.tools.some(
      (tool) => tool.toolRef.canonicalId === "keiko.jira.report",
    );
    return offered &&
      reportDownloadMissing(this.settledExchanges, this.options.message.content, content)
      ? [
          {
            content: reportDownloadCorrection(),
            log: { correctionKind: "report-download-missing", announcementCount: 1 },
          },
        ]
      : [];
  }

  private answerCorrection(
    answer: NormalizedResponse,
    request: GatewayCallRequest,
  ): { readonly content: string; readonly logs: readonly AnswerCorrectionLog[] } | undefined {
    const corrections: { readonly content: string; readonly log: AnswerCorrectionLog }[] = [];
    const omitted = omittedReportFindingKeys(this.settledExchanges, answer.content);
    if (omitted.length > 0)
      corrections.push({
        content: reportFindingCorrection(omitted),
        log: { correctionKind: "report-omission", omittedFindingCount: omitted.length },
      });
    const mismatched = reportCoverageMismatches(this.settledExchanges, answer.content);
    if (mismatched.length > 0)
      corrections.push({
        content: reportCoverageCorrection(mismatched),
        log: { correctionKind: "report-coverage", mismatchedRequirementCount: mismatched.length },
      });
    const context = this.detectionContext(request);
    const unsupported = unsupportedIssueKeys(this.settledExchanges, context, answer.content);
    if (unsupported.length > 0)
      corrections.push({
        content: unsupportedIssueKeyCorrection(unsupported),
        log: { correctionKind: "unsupported-issue-key", unsupportedKeyCount: unsupported.length },
      });
    const approvals = this.unsupportedApprovalClaims(answer.content);
    corrections.push(
      ...claimedActionCorrections(this.settledExchanges, answer.content, context, approvals),
      ...this.reportDownloadCorrections(answer.content),
    );
    const coverage = knowledgeTurnCoverage(this.settledExchanges, {
      incidentalReadCallIds: [...this.incidentalKnowledgeReadCallIds],
    });
    const knowledge = coverage === undefined ? undefined : knowledgeCoverageCorrection(coverage);
    if (knowledge !== undefined && coverage !== undefined)
      corrections.push({
        content: knowledge,
        log: {
          correctionKind: "knowledge-coverage",
          pendingKnowledgePageCount: coverage.pendingPageCount,
        },
      });
    return corrections.length === 0
      ? undefined
      : {
          content: corrections.map((entry) => entry.content).join("\n\n"),
          logs: corrections.map((entry) => entry.log),
        };
  }

  /**
   * A tool call the gateway rejected again after its own schema correction ends neither the turn nor
   * the settled work behind it (S08 of epic #4173: Gemma's second `jira.create` without
   * `links[].type` ended the turn as a model failure), and neither does a round the model completed
   * with nothing at all (S07 and S19: Gemma, after a settled read). The next round carries a body-free
   * correction, once per streak: a round that dispatches a tool call restores the allowance, and a
   * second such round without progress ends the turn as before. Every round stays inside the
   * Authority Envelope's model-call budget; nothing was executed for the unusable round.
   */
  private async callRound(
    model: ModelPort,
    round: GatewayCallRequest,
    signal: AbortSignal,
    retryFollows?: (error: unknown) => boolean,
  ): Promise<NormalizedResponse | undefined> {
    try {
      const response = await model.call(round, this.context.signal);
      this.clearCorrection();
      return response;
    } catch (error) {
      if (this.retryKeepsTurnOpen(signal) && retryFollows?.(error) === true) throw error;
      const correction = this.correctedSinceProgress ? undefined : unusableRoundCorrection(error);
      // The turn ends here: a later synthesis pass that reuses it never inherits the correction.
      this.clearCorrection();
      if (correction === undefined || this.context.signal.aborted) throw error;
      this.chargeFailedUsage(error);
      this.correction = { role: "system", content: correction.content };
      this.correctedSinceProgress = true;
      this.correctionAdmissionPending = true;
      recordChatToolTurnCorrected(processServerLogSink(), {
        correlationId: this.options.correlationId,
        messageId: this.options.message.id,
        settledExchangeCount: this.settledExchanges.length,
        correctionKind: correction.kind,
      });
      return undefined;
    }
  }

  private clearCorrection(): void {
    this.correction = undefined;
    this.correctionWithoutTools = false;
    this.correctionAdmissionPending = false;
  }
}

function previousUserMessage(
  history: readonly ChatMessage[],
  currentId: string,
): ChatMessage | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message?.role === "user" && message.id !== currentId) return message;
  }
  return undefined;
}

/**
 * What an answer claims that its own turn does not bear out (#4355): a created issue no create call
 * made, a tool call written as text, and internal report result keys printed as if they were prose.
 */
function claimedActionCorrections(
  exchanges: readonly ChatToolExchange[],
  answer: string,
  context: readonly string[],
  approvals: number,
): { readonly content: string; readonly log: AnswerCorrectionLog }[] {
  const announced = announcedCreateCount(exchanges, answer, context);
  const writtenCalls = toolCallsWrittenAsText(answer);
  const rawKeys = rawReportKeys(exchanges, answer);
  return [
    ...(announced === 0
      ? []
      : [
          {
            content: announcedCreateCorrection(announced),
            log: { correctionKind: "announced-create", announcementCount: announced } as const,
          },
        ]),
    ...(writtenCalls === 0
      ? []
      : [
          {
            content: toolCallAsTextCorrection(writtenCalls),
            log: { correctionKind: "tool-call-as-text", announcementCount: writtenCalls } as const,
          },
        ]),
    ...(approvals === 0
      ? []
      : [
          {
            content: unsupportedApprovalCorrection(approvals),
            log: {
              correctionKind: "approval-not-requested",
              announcementCount: approvals,
            } as const,
          },
        ]),
    ...(rawKeys.length === 0
      ? []
      : [
          {
            content: rawReportKeyCorrection(rawKeys),
            log: { correctionKind: "raw-report-key", rawReportKeyCount: rawKeys.length } as const,
          },
        ]),
  ];
}

const EMPTY_ROUND_CORRECTION =
  "Your previous answer was empty. Call the next tool now, or give the final answer.";

/**
 * What the next round tells the model after a round the turn could not use. The gateway leaves an
 * answer with nothing in it as the model's final word (#3610), and a turn has a next round to give;
 * one whose steered repair already failed has had its correction.
 */
function unusableRoundCorrection(
  error: unknown,
): { readonly content: string; readonly kind: "tool-schema" | "empty-answer" } | undefined {
  if (error instanceof GatewayToolCatalogError) {
    const content = error.correction();
    return content === undefined ? undefined : { content, kind: "tool-schema" };
  }
  return error instanceof ProviderEmptyAnswerError && error.outputRepair === undefined
    ? { content: EMPTY_ROUND_CORRECTION, kind: "empty-answer" }
    : undefined;
}

/** Tool rounds are withheld until their complete result identifies final text or an invocation. */
async function collectToolRound(
  stream: AsyncIterable<GatewayStreamChunk>,
): Promise<NormalizedResponse> {
  for await (const chunk of stream) if (chunk.type === "done") return chunk.response;
  throw new Error("Chat provider stream ended without completion.");
}

/** Consumer-facing turn operations, independent of a provider adapter's private fields. */
export type ChatToolTurnPort = Pick<
  ChatToolTurn,
  | "onTranscript"
  | "hasUsableObservation"
  | "meter"
  | "stream"
  | "call"
  | "signal"
  | "deadlineAtMs"
  | "answersAtDeadline"
  | "answersAfterScopeChange"
  | "endedEarly"
  | "reportsToolAction"
  | "reportEvidence"
  | "readOnlySynthesisRequest"
  | "settleRetryFailure"
  | "bindEvidenceSources"
> & {
  readonly initialPromptOverhead?: ChatToolTurn["initialPromptOverhead"];
  /** Absent on a turn double; a real turn numbers follow-up search passages for citation. */
  readonly knowledgeCitations?: KnowledgeCitationReadout | undefined;
  /** Present only on a turn whose source is the connected-folder tool. */
  readonly connectedFolder?: ConnectedFolderTurnReadout | undefined;
};

/** What a connected-folder turn reports about itself to the grounded answer that owns it. */
export interface ConnectedFolderTurnReadout {
  /** Every line window the tool returned to the model in this turn, in the order returned. */
  readonly returnedWindows: () => readonly ConnectedFolderToolWindow[];
  /**
   * Settles when the index work of the calls finished so far has reached the store. The answer never
   * waits for it; it never rejects, and a rejected write is reported as a diagnostic.
   */
  readonly indexFlushed: () => Promise<void>;
}

/** Source-specific authority adapters use the same catalog/log/budget and invocation registry wiring. */
export function bindChatToolCatalog<Consumer extends CatalogConsumer>(options: {
  readonly deps: Pick<
    UiHandlerDeps,
    | "diagnostics"
    | "chatGitHubSupplement"
    | "chatRetainsGitHubObservations"
    | "chatAskHumanSupplement"
  >;
  readonly managed: ManagedProviderCatalog<Consumer>;
  readonly context: Consumer["context"];
  readonly consumerPort: CatalogConsumerPort<Consumer>;
  readonly admission: Pick<CatalogToolBinderInput<Consumer>, "authorityPort" | "approvalPort">;
  readonly budgetPort: CatalogToolBudgetPort<Consumer>;
  readonly invocationRegistry?: CodingToolInvocationRegistry;
}): CatalogToolBinder {
  const { deps, managed, context, consumerPort, admission, budgetPort } = options;
  const input: CatalogToolBinderInput<Consumer> = {
    ...admission,
    consumerPort,
    projection: managed.projection,
    handlerBindings: managed.handlerBindings,
    budgetPort,
    logPort: {
      primary: processServerLogSink(),
      diagnostics: deps.diagnostics ?? defaultServerDiagnosticSink,
    },
  };
  const runtime = {
    catalog: managed.catalog,
    context: (): Consumer["context"] => context,
    now: Date.now,
    mintId: randomUUID,
    invocationRegistry:
      options.invocationRegistry ?? createCodingToolInvocationRegistry({ now: Date.now }),
  };
  const github = deps.chatGitHubSupplement;
  const askHuman = deps.chatAskHumanSupplement;
  const bind: typeof createCatalogToolBinder = (given, composition) =>
    bindWithAskHuman(given, composition, askHuman);
  if (github !== undefined) return bindWithGitHub(managed, input, runtime, github, bind);
  const retained = deps.chatRetainsGitHubObservations;
  return bind(retained === undefined ? input : withoutWritesAfterGitHub(input, retained), runtime);
}

type ClaimKind =
  "announced-create" | "tool-call-as-text" | "approval-not-requested" | "report-download-missing";

/** The corrections that name an effect the answer claims; the Chat marks such a claim. */
function claimKinds(logs: readonly AnswerCorrectionLog[]): readonly ClaimKind[] {
  return logs.flatMap(({ correctionKind }) =>
    correctionKind === "announced-create" ||
    correctionKind === "tool-call-as-text" ||
    correctionKind === "approval-not-requested" ||
    correctionKind === "report-download-missing"
      ? [correctionKind]
      : [],
  );
}
