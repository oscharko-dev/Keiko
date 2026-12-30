import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import type { ContextProfile, ModelKind } from "@oscharko-dev/keiko-contracts";
import type { SentGroundedPrompt } from "./grounded-prompt-context.js";
import type { ContextSelectionConfidence } from "@oscharko-dev/keiko-contracts/connected-context";

import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import type { RouteResult } from "./routes.js";
import { correlationIdOrUnknown, isValidCorrelationId } from "./correlation.js";
import { getServerLogger, type ServerLogSink } from "./observability/index.js";
import type { GatewayPromptAssembly } from "./chat-prompt-budget.js";
import { estimateFinalPromptTokens } from "./chat-prompt-budget-token-summary.js";

type ObservedModelKind = ModelKind | "unknown";
const CHAT_REJECTION_REASONS = [
  "readiness",
  "generation",
  "grounding-scope",
  // An image of the question is gone.
  "attachments-unavailable",
  // The model chosen now cannot take what the question carries; its images were not looked for.
  "attachments-unsupported",
] as const;
export type ChatRejectionReason = (typeof CHAT_REJECTION_REASONS)[number];
const CHAT_REJECTION_REASON_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: CHAT_REJECTION_REASONS,
} as const;
// Which readiness state refused a model: `unobserved` when this process holds no current
// observation for it (nothing checked it since start or since the configuration changed),
// `not-ready` when a check ran and failed.
export type ChatReadinessObservation = "unobserved" | "not-ready";

// #4228: the standing profile and the memories retrieved for an answer, as counts only.
interface MemorySelectionLogFields {
  readonly profileEntryCount?: number;
  readonly profileTokens?: number;
  readonly profileDroppedCount?: number;
  readonly profileRetrievedCount?: number;
  readonly retrievedMemoryCount?: number;
  /** Earlier, superseded values the retrieved memories carried to the answer (#4223). */
  readonly earlierValueCount?: number;
  readonly belowFloorMemoryCount?: number;
  readonly lexicalFloorDropCount?: number;
  readonly commonQueryWordCount?: number;
  readonly lexicalPoolCount?: number;
  readonly semanticFloor?: number;
}

// What the recall filters saw and held back, apart from what reached the prompt.
const MEMORY_RECALL_LOG_FIELDS = {
  belowFloorMemoryCount: { type: "integer", dataClass: "count", required: false },
  lexicalFloorDropCount: { type: "integer", dataClass: "count", required: false },
  commonQueryWordCount: { type: "integer", dataClass: "count", required: false },
  lexicalPoolCount: { type: "integer", dataClass: "count", required: false },
  semanticFloor: { type: "number", dataClass: "count", required: false },
} as const;

const MEMORY_SELECTION_LOG_FIELDS = {
  profileEntryCount: { type: "integer", dataClass: "count", required: false },
  profileTokens: { type: "integer", dataClass: "count", required: false },
  profileDroppedCount: { type: "integer", dataClass: "count", required: false },
  profileRetrievedCount: { type: "integer", dataClass: "count", required: false },
  retrievedMemoryCount: { type: "integer", dataClass: "count", required: false },
  earlierValueCount: { type: "integer", dataClass: "count", required: false },
  ...MEMORY_RECALL_LOG_FIELDS,
} as const;

export interface ChatResponseMemoryActivity extends MemorySelectionLogFields {
  readonly uncitedMemoryContextMarkerCount: number;
  readonly memoryContextDisposition: "included" | "excluded" | "not-requested";
}

interface ChatRejectionModelEvidence {
  readonly modelIdDigest?: string | undefined;
  readonly readinessObservation?: ChatReadinessObservation | undefined;
}

const MAX_REJECTION_MODEL_ID_DIGEST_CHARS = 16;
export type GitChangeDescriptionTurnDenial = "authority-expired" | "model-egress-denied";
export type GitChangeDescriptionTargetDenial =
  "repository-unavailable" | "reader-unauthorized" | "remote-unresolved";

export interface ChatTurnActivityFields {
  readonly messageCount: number;
  readonly systemCount: number;
  readonly userCount: number;
  readonly assistantCount: number;
  readonly toolCount: number;
  readonly imageAttachmentCount: number;
  readonly imageAttachmentBytes: number;
}

const CHAT_REJECTION_REGISTRATION = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "gateway",
  owner: "keiko-server",
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["chat-admission"],
  releaseImpact: "patch",
} as const;

const CHAT_REJECTION_COMMON_FIELDS = {
  modelKind: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["chat", "embedding", "ocr-vision", "voice", "unknown"],
  },
  // The refused model and, for a readiness refusal, the state that refused it. Without them a
  // refusal read as a failed live check even when no check had run in this process (#3557). The
  // model is only ever the digest `observability/model-id-evidence.ts` projects, never the id: a
  // model id is caller content or operator-chosen text that no check proves body-free.
  modelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
  readinessObservation: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["unobserved", "not-ready"],
  },
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const;

const CHAT_CREATION_REJECTED_OPERATION = defineActivityLogOperation({
  ...CHAT_REJECTION_REGISTRATION,
  op: "chat.creation.rejected",
  emitter: "chat-activity.logChatCreationRejectionEvent",
  fields: {
    ...CHAT_REJECTION_COMMON_FIELDS,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["readiness", "configuration"],
    },
  },
  proofIds: ["chat.creation.rejected.reason"],
});

const CHAT_CREATION_OPENED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.creation.opened",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-activity.logChatCreationOpenedEvent",
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-admission"],
  releaseImpact: "patch",
  fields: {
    modelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
    readinessObservation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ready", "unobserved", "not-ready"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  proofIds: ["chat.creation.opened.line"],
});

const CHAT_REGENERATION_REJECTED_OPERATION = defineActivityLogOperation({
  ...CHAT_REJECTION_REGISTRATION,
  op: "chat.regeneration.rejected",
  emitter: "chat-activity.logChatRejectionEvent.regeneration",
  fields: {
    ...CHAT_REJECTION_COMMON_FIELDS,
    reason: CHAT_REJECTION_REASON_FIELD,
  },
  proofIds: ["chat.regeneration.rejected.reason"],
});

const CHAT_SEND_REJECTED_OPERATION = defineActivityLogOperation({
  ...CHAT_REJECTION_REGISTRATION,
  op: "chat.send.rejected",
  emitter: "chat-activity.logChatRejectionEvent.send",
  fields: {
    ...CHAT_REJECTION_COMMON_FIELDS,
    reason: {
      ...CHAT_REJECTION_REASON_FIELD,
      values: [...CHAT_REJECTION_REASONS, "attachment-limit"],
    },
  },
  proofIds: ["chat.send.rejected.reason"],
});

const REQUIRED_COUNT = { type: "integer", dataClass: "count", required: true } as const;

const CHAT_TURN_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.turn.started",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-activity.logChatTurnStartedEvent",
  fields: {
    messageCount: REQUIRED_COUNT,
    systemCount: REQUIRED_COUNT,
    userCount: REQUIRED_COUNT,
    assistantCount: REQUIRED_COUNT,
    toolCount: REQUIRED_COUNT,
    imageAttachmentCount: REQUIRED_COUNT,
    imageAttachmentBytes: REQUIRED_COUNT,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.turn.started.shape"],
  releaseImpact: "patch",
});

const CHAT_RESPONSE_MESSAGE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.response.message",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-activity.logChatResponseMessage",
  fields: {
    uncitedMemoryContextMarkerCount: { type: "integer", dataClass: "count", required: false },
    ...MEMORY_SELECTION_LOG_FIELDS,
    memoryContextDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["included", "excluded", "not-requested"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.response.message.causality"],
  releaseImpact: "patch",
});

const CHAT_CONTEXT_SELECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.context.selected",
  diagnosticWhen: [{ field: "omittedSummaryCategories", positive: true }],
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-activity.logChatContextSelection",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["verbatim", "compacted"],
    },
    omittedSummaryCategories: { type: "integer", dataClass: "count", required: true },
    compactedHistoryMessages: { type: "integer", dataClass: "count", required: true },
    retainedHistoryMessages: { type: "integer", dataClass: "count", required: true },
    historyDocumentCandidates: { type: "integer", dataClass: "count", required: false },
    documentCandidates: { type: "integer", dataClass: "count", required: false },
    documentsDelivered: { type: "integer", dataClass: "count", required: false },
    ...MEMORY_SELECTION_LOG_FIELDS,
    tokensBefore: { type: "integer", dataClass: "count", required: true },
    tokensAfter: { type: "integer", dataClass: "count", required: true },
    tokensSaved: { type: "integer", dataClass: "count", required: true },
    promptTokens: { type: "integer", dataClass: "count", required: true },
    skillId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 64 },
    skillRevision: { type: "integer", dataClass: "count", required: false },
    skillDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    skillInstructionTokens: { type: "integer", dataClass: "count", required: false },
    inputBudget: { type: "integer", dataClass: "count", required: true },
    sourceSelectionConfidence: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["high", "low"],
    },
    imageCount: { type: "integer", dataClass: "count", required: true },
    imageReserveTokens: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.context.selected.budget"],
  releaseImpact: "patch",
});

const PR_DESCRIPTION_CHAT_TURN_ADMITTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.chat.turn.admitted",
  category: "security",
  owner: "keiko-server",
  emitter: "chat-activity.logGitChangeTurnAuthorityEvent.admitted",
  fields: {
    relationshipId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["pr-description-chat-authority"],
  proofIds: ["pr-description.chat.turn.admitted.relationship"],
  releaseImpact: "patch",
});

const PR_DESCRIPTION_CHAT_TURN_DENIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.chat.turn.denied",
  category: "security",
  owner: "keiko-server",
  emitter: "chat-activity.logGitChangeTurnAuthorityEvent.denied",
  fields: {
    relationshipId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["authority-expired", "model-egress-denied"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["pr-description-chat-authority"],
  proofIds: ["pr-description.chat.turn.denied.reason"],
  releaseImpact: "patch",
});

const GIT_CHANGE_DESCRIPTION_TARGET_DENIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git-change.chat.description-target.denied",
  category: "security",
  owner: "keiko-server",
  emitter: "chat-activity.gitChangeDescriptionTargetDeniedEvent",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["repository-unavailable", "reader-unauthorized", "remote-unresolved"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-change-description-target"],
  proofIds: ["git-change.chat.description-target.denied.reason"],
  releaseImpact: "patch",
});

const GIT_CHANGE_CHAT_APPLY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git-change.chat.apply",
  category: "process",
  owner: "keiko-server",
  emitter: "chat-activity.gitChangeApplyEvent",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["preview", "observed", "blocked"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["git-change-description-apply"],
  proofIds: ["git-change.chat.apply.outcome"],
  releaseImpact: "patch",
});

function rejectionErrorKind(reason: ChatRejectionReason): ActivityLogErrorKind {
  if (reason === "readiness") return "unavailable";
  return reason === "generation" ? "internal" : "invalid-request";
}

// The caller (chat-handlers.ts) has already projected the candidate model id through
// `observability/model-id-evidence.ts` into its digest; the id itself never reaches this module.
// This only bounds defensively (in case a future caller forgets to) and reshapes into the emitted
// field set.
function rejectionModelFields(evidence: ChatRejectionModelEvidence): {
  readonly modelIdDigest?: string;
  readonly readinessObservation?: ChatReadinessObservation;
} {
  return {
    ...(evidence.modelIdDigest === undefined
      ? {}
      : { modelIdDigest: evidence.modelIdDigest.slice(0, MAX_REJECTION_MODEL_ID_DIGEST_CHARS) }),
    ...(evidence.readinessObservation === undefined
      ? {}
      : { readinessObservation: evidence.readinessObservation }),
  };
}

export function logChatCreationRejectionEvent(
  input: ChatRejectionModelEvidence & {
    readonly correlationId: string | undefined;
    readonly status: number;
    readonly reason: "readiness" | "configuration";
    readonly modelKind: ObservedModelKind;
  },
): void {
  getServerLogger().warn(
    activityLogEvent(
      CHAT_CREATION_REJECTED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(input.correlationId),
        status: input.status,
        errorKind: input.reason === "readiness" ? "unavailable" : "invalid-request",
      },
      {
        reason: input.reason,
        modelKind: input.modelKind,
        ...rejectionModelFields(input),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

export function logChatCreationOpenedEvent(
  correlationId: string | undefined,
  readinessObservation: ChatReadinessObservation | "ready",
  model: { readonly modelIdDigest?: string },
): void {
  getServerLogger().info(
    activityLogEvent(
      CHAT_CREATION_OPENED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { ...model, readinessObservation, completeness: "complete", loss: "none" },
    ),
  );
}

export function logChatAttachmentLimit(correlationId: string | undefined): void {
  getServerLogger().warn(
    activityLogEvent(
      CHAT_SEND_REJECTED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        status: 400,
        errorKind: "invalid-request",
      },
      { reason: "attachment-limit", modelKind: "unknown", completeness: "complete", loss: "none" },
    ),
  );
}

export function logChatRejectionEvent(
  operation: "chat.send.rejected" | "chat.regeneration.rejected",
  input: ChatRejectionModelEvidence & {
    readonly correlationId: string | undefined;
    readonly status: number;
    readonly reason: ChatRejectionReason;
    readonly modelKind: ObservedModelKind;
  },
): void {
  const envelope = {
    correlationId: correlationIdOrUnknown(input.correlationId),
    status: input.status,
    errorKind: rejectionErrorKind(input.reason),
  } as const;
  const fields = {
    reason: input.reason,
    modelKind: input.modelKind,
    ...rejectionModelFields(input),
    completeness: "complete",
    loss: "none",
  } as const;
  if (operation === "chat.send.rejected") {
    getServerLogger().warn(activityLogEvent(CHAT_SEND_REJECTED_OPERATION, envelope, fields));
  } else {
    getServerLogger().warn(
      activityLogEvent(CHAT_REGENERATION_REJECTED_OPERATION, envelope, fields),
    );
  }
}

export function logChatTurnStartedEvent(
  correlationId: string | undefined,
  fields: ChatTurnActivityFields,
): void {
  getServerLogger().info(
    activityLogEvent(
      CHAT_TURN_STARTED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { ...fields, completeness: "complete", loss: "none" },
    ),
  );
}

function selectedSkillLogFields(
  assembly: Pick<SentGroundedPrompt, "protectedSkill">,
): Record<string, unknown> {
  const usage = assembly.protectedSkill;
  return usage === undefined
    ? {}
    : {
        skillId: usage.reference.id,
        skillRevision: usage.reference.revision,
        skillDigest: usage.reference.digest,
        skillInstructionTokens: usage.estimatedTokens,
      };
}

/** Record the selection before dispatch so failed or cancelled turns retain their budget evidence. */
/** Counts of the memory an answer received; nothing when memory was off for the turn. */
export function memorySelectionLogFields(
  memory: ConversationMemoryResultWire | undefined,
): MemorySelectionLogFields {
  if (memory?.context.enabled !== true) return {};
  return {
    ...profileLogFields(memory.context.profile),
    profileRetrievedCount: memory.context.profileRetrievedCount ?? 0,
    retrievedMemoryCount: memory.context.memories.length,
    earlierValueCount: memory.context.memories.reduce(
      (count, entry) => count + (entry.earlierValues?.length ?? 0),
      0,
    ),
    belowFloorMemoryCount: memory.context.belowFloorCount ?? 0,
    ...(memory.context.lexicalEvidence === undefined
      ? {}
      : {
          lexicalPoolCount: memory.context.lexicalEvidence.poolSize,
          commonQueryWordCount: memory.context.lexicalEvidence.commonQueryWords,
          lexicalFloorDropCount: memory.context.lexicalEvidence.floorDrops,
        }),
    ...(memory.context.semanticFloor === undefined
      ? {}
      : { semanticFloor: memory.context.semanticFloor }),
  };
}

function profileLogFields(
  profile: ConversationMemoryResultWire["context"]["profile"],
): Pick<MemorySelectionLogFields, "profileEntryCount" | "profileTokens" | "profileDroppedCount"> {
  return {
    profileEntryCount: profile?.entries.length ?? 0,
    profileTokens: profile?.tokens ?? 0,
    profileDroppedCount: profile?.droppedCount ?? 0,
  };
}

export function logChatContextSelection(
  correlationId: string | undefined,
  assembly: GatewayPromptAssembly,
  imageCount: number,
  historyDocumentCandidates?: number,
  memory?: ConversationMemoryResultWire,
  documentCandidates?: number,
): void {
  const { compaction, diagnostics } = assembly;
  const compacted = compaction !== undefined;
  const historyMetrics = contextHistoryMetrics(assembly);
  const { tokensBefore, tokensAfter } = historyMetrics;
  const textTokens = estimateFinalPromptTokens(
    assembly.messages,
    diagnostics.profile.tokenAccounting,
    diagnostics.profile.maxInputTokens,
  );
  getServerLogger().info(
    activityLogEvent(
      CHAT_CONTEXT_SELECTED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        state: compacted ? "compacted" : "verbatim",
        ...historyMetrics,
        ...(historyDocumentCandidates === undefined ? {} : { historyDocumentCandidates }),
        ...(documentCandidates === undefined
          ? {}
          : { documentCandidates, documentsDelivered: assembly.deliveredDocumentIndexes.length }),
        ...memorySelectionLogFields(memory),
        ...selectedSkillLogFields(assembly),
        tokensSaved: Math.max(0, tokensBefore - tokensAfter),
        promptTokens: diagnostics.totalEstimatedTokens,
        inputBudget: diagnostics.profile.effectiveInputBudget,
        imageCount,
        imageReserveTokens: Math.max(0, diagnostics.totalEstimatedTokens - textTokens),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

/** Grounded prompts have no history-message or image lane; log the actual fitted dispatch. */
export function logGroundedPromptSelection(
  correlationId: string | undefined,
  prompt: Pick<SentGroundedPrompt, "messages" | "sentEvidencePacks" | "protectedSkill">,
  inputBudget: number,
  accounting?: ContextProfile["tokenAccounting"],
): void {
  const tokens = countGatewayPromptTokens({ messages: prompt.messages }, accounting);
  const confidence = sentSourceConfidence(prompt);
  getServerLogger().info(
    activityLogEvent(
      CHAT_CONTEXT_SELECTED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        state: "verbatim",
        omittedSummaryCategories: 0,
        compactedHistoryMessages: 0,
        retainedHistoryMessages: 0,
        tokensBefore: 0,
        tokensAfter: 0,
        tokensSaved: 0,
        promptTokens: tokens,
        ...selectedSkillLogFields(prompt),
        inputBudget,
        ...(confidence === undefined ? {} : { sourceSelectionConfidence: confidence }),
        imageCount: 0,
        imageReserveTokens: 0,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function sentSourceConfidence(
  prompt: Pick<SentGroundedPrompt, "sentEvidencePacks">,
): ContextSelectionConfidence | undefined {
  const confidence = prompt.sentEvidencePacks?.map(
    (pack) => pack.diagnostics?.selection?.selectionConfidence,
  );
  if (confidence?.includes("low")) return "low";
  return confidence !== undefined &&
    confidence.length > 0 &&
    confidence.every((value) => value === "high")
    ? "high"
    : undefined;
}

function contextHistoryMetrics(assembly: GatewayPromptAssembly): {
  readonly omittedSummaryCategories: number;
  readonly compactedHistoryMessages: number;
  readonly retainedHistoryMessages: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
} {
  const history = assembly.diagnostics.lanes.find((lane) => lane.laneId === "history-summary");
  const compacted = assembly.compaction !== undefined;
  const compaction = assembly.compaction ?? { itemsBefore: 0, tokensBefore: 0, tokensAfter: 0 };
  return {
    omittedSummaryCategories: history?.provenanceCounts?.omittedSummaryCategories ?? 0,
    compactedHistoryMessages: compaction.itemsBefore,
    retainedHistoryMessages: Math.max(0, (history?.includedItems ?? 0) - Number(compacted)),
    tokensBefore: compaction.tokensBefore,
    tokensAfter: compaction.tokensAfter,
  };
}

/** Connect durable assistant identities to each successful request, including replay/regeneration. */
export function logChatResponseMessages(body: unknown, correlationId: string | undefined): void {
  if (typeof body !== "object" || body === null || !("messages" in body)) return;
  if (!Array.isArray(body.messages)) return;
  const messages: readonly unknown[] = body.messages;
  for (const message of messages) {
    if (!isAssistantMessageIdentity(message)) continue;
    logChatResponseMessage(message.id, correlationId);
  }
}

export function logChatResponseMessage(
  assistantMessageId: string,
  correlationId: string | undefined,
  memory?: ChatResponseMemoryActivity,
): void {
  if (!isValidCorrelationId(assistantMessageId)) return;
  getServerLogger().info(
    activityLogEvent(
      CHAT_RESPONSE_MESSAGE_OPERATION,
      {
        correlationId: assistantMessageId,
        ...(correlationId === undefined || correlationId === assistantMessageId
          ? {}
          : { parentCorrelationId: correlationId }),
      },
      { completeness: "complete", loss: "none", ...memory },
    ),
  );
}

function isAssistantMessageIdentity(message: unknown): message is { readonly id: string } {
  return (
    typeof message === "object" &&
    message !== null &&
    "role" in message &&
    message.role === "assistant" &&
    "id" in message &&
    typeof message.id === "string"
  );
}

export function logChatResponse(
  result: RouteResult,
  correlationId: string | undefined,
): RouteResult {
  if (result.status === 200) logChatResponseMessages(result.body, correlationId);
  return result;
}

export function logGitChangeTurnAuthorityEvent(
  correlationId: string | undefined,
  admission:
    | { readonly admitted: true }
    | { readonly admitted: false; readonly reason: GitChangeDescriptionTurnDenial },
  relationshipId: string,
): void {
  const resolvedCorrelationId = correlationIdOrUnknown(correlationId);
  if (admission.admitted) {
    getServerLogger().info(
      activityLogEvent(
        PR_DESCRIPTION_CHAT_TURN_ADMITTED_OPERATION,
        { correlationId: resolvedCorrelationId },
        { relationshipId, completeness: "complete", loss: "none" },
      ),
    );
    return;
  }
  getServerLogger().warn(
    activityLogEvent(
      PR_DESCRIPTION_CHAT_TURN_DENIED_OPERATION,
      {
        correlationId: resolvedCorrelationId,
        errorKind:
          admission.reason === "authority-expired" ? "validation-failed" : "authority-denied",
      },
      {
        relationshipId,
        reason: admission.reason,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

export function logGitChangeDescriptionTargetDenied(
  sink: ServerLogSink,
  correlationId: string,
  reason: GitChangeDescriptionTargetDenial,
): void {
  sink.write(
    activityLogEvent(
      GIT_CHANGE_DESCRIPTION_TARGET_DENIED_OPERATION,
      {
        level: "warn",
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: reason === "reader-unauthorized" ? "authority-denied" : "unavailable",
      },
      { reason, completeness: "complete", loss: "none" },
    ),
  );
}

export function logGitChangeApply(
  sink: ServerLogSink,
  correlationId: string,
  outcome: "preview" | "observed" | "blocked",
): void {
  sink.write(
    activityLogEvent(
      GIT_CHANGE_CHAT_APPLY_OPERATION,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        ...(outcome === "blocked" ? { errorKind: "conflict" as const } : {}),
      },
      { outcome, completeness: "complete", loss: "none" },
    ),
  );
}

const CHAT_GROUNDED_TOOL_ROUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.grounded-tool-round.completed",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-activity.logGroundedToolRound",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["orchestration", "synthesis"],
    },
    toolCallCount: { type: "integer", dataClass: "count", required: true },
    remainingSynthesisCalls: { type: "integer", dataClass: "count", required: true },
    requirementUnitCount: { type: "integer", dataClass: "count", required: false },
    excerptRequirementCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.grounded-tool-round.completed.schedule"],
  releaseImpact: "patch",
});

export function logGroundedToolRound(
  correlationId: string | undefined,
  toolCallCount: number,
  remainingSynthesisCalls: number,
  coverage?: { readonly unitCount: number; readonly shownCount: number },
): void {
  getServerLogger().info(
    activityLogEvent(
      CHAT_GROUNDED_TOOL_ROUND_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        phase: toolCallCount > 0 ? "orchestration" : "synthesis",
        toolCallCount,
        remainingSynthesisCalls,
        ...(coverage === undefined
          ? {}
          : {
              requirementUnitCount: coverage.unitCount,
              excerptRequirementCount: coverage.shownCount,
            }),
      },
    ),
  );
}
