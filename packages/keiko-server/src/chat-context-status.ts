import { markdownSkillInstructionTokens } from "./markdown-skill-prompt.js";
import { chatConnectorTools, type ChatConnectorTools } from "./chat-context-connectors.js";
import type {
  ChatContextStatusWire,
  GroundedPromptContextWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ContextCompactionRecord, ContextProfile } from "@oscharko-dev/keiko-contracts";
import { findConfiguredCapability } from "@oscharko-dev/keiko-model-gateway";
import { DEFAULT_CONTEXT_PROFILE } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { ContextOverflowError } from "@oscharko-dev/keiko-security/errors/gateway";
import {
  currentContextProfileForModel,
  currentGatewayConfig,
  currentRedactionSecrets,
  type UiHandlerDeps,
} from "./deps.js";
import { gatewayMessagesForTurn, usableGatewayTurns } from "./conversation-gateway.js";
import { composeConversationPrompt, conversationSystemPrompt } from "./conversation-prompt.js";
import { deploymentContentPolicy } from "./content-redactor.js";
import {
  conversationForGatewayWithCompaction,
  countConversationCheckpointTokens,
  type ConversationCompactionOutcome,
} from "./conversation-compaction.js";
import {
  captureChatHistoryWithCheckpoint,
  checkpointFitsProfile,
  loadHistoryCheckpoint,
  stampHistoryRevision,
  type LoadedHistoryCheckpoint,
} from "./chat-history-snapshot.js";
import {
  persistChatCompactionEvidence,
  type ChatCompactionEvidenceInput,
} from "./chat-compaction-evidence.js";
import { persistRequiredChatContinuityCheckpoint } from "./chat-continuity-checkpoint.js";
import { UiStoreError } from "./store/index.js";
import { logChatContextFailure, logChatContextManagement } from "./chat-context-log.js";
import {
  contextBreakdown,
  type ContextBreakdownInput,
  type ConversationShare,
} from "./chat-context-breakdown.js";
import {
  AUTOMATIC_COMPACTION_TARGET,
  AUTOMATIC_COMPACTION_THRESHOLD,
  MANUAL_COMPACTION_THRESHOLD,
} from "./chat-compaction-thresholds.js";
import { hasGroundingScope } from "./chat-grounding.js";
import {
  groundedConversationLaneProfile,
  recentGroundedHistoryReserve,
} from "./grounded-conversation-continuity.js";

function checkpointForProfile(
  loaded: LoadedHistoryCheckpoint,
  profile: ContextProfile,
): ContextCompactionRecord | undefined {
  const checkpoint = loaded.record;
  if (checkpoint?.conversationCoverage?.contextWindowTokens === undefined) return undefined;
  return checkpointFitsProfile(checkpoint, profile) ? checkpoint : undefined;
}

interface CountedHistory {
  readonly tokens: number;
  readonly systemTokens: number;
  readonly messageTokens: number;
  readonly messages: number;
  readonly checkpointUsed: boolean;
  readonly checkpointTokens: number;
  readonly latestPromptContext: GroundedPromptContextWire | undefined;
}

function historyContent(
  message: Parameters<typeof usableGatewayTurns>[0][number],
  grounded: boolean,
): string {
  const turns = usableGatewayTurns([message]);
  if (grounded) return JSON.stringify(turns.flatMap(gatewayMessagesForTurn));
  return turns[0]?.content ?? message.content;
}

function countHistory(
  deps: UiHandlerDeps,
  chatId: string,
  profile: ContextProfile,
  checkpoint: ContextCompactionRecord | undefined,
  grounded = false,
): CountedHistory {
  const systemTokens = countGatewayPromptTokens(
    {
      messages: [
        { role: "system", content: conversationSystemPrompt(deploymentContentPolicy(deps)) },
      ],
    },
    profile.tokenAccounting,
  );
  let messageTokens = 0;
  let messages = 0;
  let checkpointUsed = false;
  let checkpointTokens = 0;
  let latestPromptContext: GroundedPromptContextWire | undefined;
  const empty = countGatewayPromptTokens({ messages: [] }, profile.tokenAccounting);
  deps.store.visitGatewayMessageUnits(chatId, "", (unit) => {
    for (const message of [...unit].reverse()) {
      latestPromptContext ??= message.groundedAnswer?.promptContext;
      if (message.id === checkpoint?.conversationCoverage?.throughMessageId) {
        checkpointTokens = countConversationCheckpointTokens(checkpoint, profile.tokenAccounting);
        checkpointUsed = true;
        return false;
      }
      if (message.role !== "user" && message.role !== "assistant") continue;
      messageTokens +=
        countGatewayPromptTokens(
          { messages: [{ role: message.role, content: historyContent(message, grounded) }] },
          profile.tokenAccounting,
        ) - empty;
      messages += 1;
    }
    return undefined;
  });
  return {
    tokens: systemTokens + checkpointTokens + messageTokens,
    systemTokens,
    messageTokens,
    messages,
    checkpointUsed,
    checkpointTokens,
    latestPromptContext,
  };
}

// Plain Chat compacts proactively once the prompt reaches 90 % of the input budget and then
// targets 70 % (chat-compaction-thresholds.ts, shared with selectGatewayPromptAssembly). The meter
// applies the same rule, so it reports what the next request will actually carry instead of the raw
// stored history — a history larger than the window is never shown as 340 % of it (customer report
// on 1.1.13).

function assumedWindowField(
  deps: UiHandlerDeps,
  modelId: string,
): Pick<ChatContextStatusWire, "contextWindowAssumed"> {
  const config = currentGatewayConfig(deps);
  const capability = config === undefined ? undefined : findConfiguredCapability(config, modelId);
  return capability?.contextWindowAssumed === true ? { contextWindowAssumed: true } : {};
}

function checkpointSavings(
  checkpoint: ContextCompactionRecord | undefined,
  counted: ReturnType<typeof countHistory>,
): Pick<ChatContextStatusWire, "compaction"> {
  if (checkpoint === undefined || !counted.checkpointUsed) return {};
  return {
    compaction: {
      tokensBefore: checkpoint.tokensBefore,
      tokensAfter: counted.checkpointTokens,
      tokensSaved: Math.max(0, checkpoint.tokensBefore - counted.checkpointTokens),
      messagesCompacted: checkpoint.itemsBefore,
    },
  };
}

interface PendingProjection {
  readonly wire: NonNullable<ChatContextStatusWire["pendingCompaction"]>;
  readonly conversation: ConversationShare;
}

// The first projected message is the system message carrying the continuity summary; everything
// after it is carried verbatim.
function projectedConversation(
  outcome: ConversationCompactionOutcome,
  systemTokens: number,
  accounting: ContextProfile["tokenAccounting"],
): ConversationShare {
  const [first, ...rest] = outcome.messages;
  const firstTokens =
    first === undefined ? 0 : countGatewayPromptTokens({ messages: [first] }, accounting);
  const total = countGatewayPromptTokens({ messages: outcome.messages }, accounting);
  return {
    systemTokens,
    summaryTokens: Math.max(0, firstTokens - systemTokens),
    summaryCount: outcome.compaction?.itemsBefore ?? 0,
    messageTokens: Math.max(0, total - firstTokens),
    messageCount: rest.length,
  };
}

// The send path assembles the next request with its current user message, whose empty scaffold
// alone is already part of the prompt it compares with the threshold and compacts to the target
// (selectGatewayPromptAssembly; grounded continuity assembles exactly that empty request). The
// meter counts the same scaffold, so a history just below the threshold is not reported as fitting
// while the send path compacts it (PR #3678 review). A draft only adds to it when sent.
function currentRequestScaffoldTokens(accounting: ContextProfile["tokenAccounting"]): number {
  const empty = countGatewayPromptTokens({ messages: [] }, accounting);
  const scaffold = { role: "user" as const, content: composeConversationPrompt("", []) };
  return countGatewayPromptTokens({ messages: [scaffold] }, accounting) - empty;
}

function pendingCompaction(
  deps: UiHandlerDeps,
  chatId: string,
  profile: ContextProfile,
  counted: CountedHistory,
  correlationId: string | undefined,
  loaded: LoadedHistoryCheckpoint,
  request: { readonly fixedTokens: number; readonly grounded: boolean },
): PendingProjection | undefined {
  const { fixedTokens, grounded } = request;
  const scaffold = currentRequestScaffoldTokens(profile.tokenAccounting) + fixedTokens;
  if (
    counted.tokens + scaffold <
    profile.effectiveInputBudget * (grounded ? 1 : AUTOMATIC_COMPACTION_THRESHOLD)
  )
    return undefined;
  const target =
    Math.floor(profile.effectiveInputBudget * (grounded ? 1 : AUTOMATIC_COMPACTION_TARGET)) -
    scaffold;
  const outcome = compactionProjection(deps, chatId, profile, target, correlationId, loaded);
  if (outcome === undefined) return undefined;
  const tokensAfter = countGatewayPromptTokens(
    { messages: outcome.messages },
    profile.tokenAccounting,
  );
  if (tokensAfter >= counted.tokens) return undefined;
  return {
    wire: {
      tokensBefore: counted.tokens,
      tokensAfter,
      messagesCompacted: outcome.compaction?.itemsBefore ?? 0,
    },
    conversation: projectedConversation(outcome, counted.systemTokens, profile.tokenAccounting),
  };
}

function storedConversation(
  counted: CountedHistory,
  checkpoint: ContextCompactionRecord | undefined,
): ConversationShare {
  return {
    systemTokens: counted.systemTokens,
    summaryTokens: counted.checkpointTokens,
    summaryCount: counted.checkpointUsed ? (checkpoint?.itemsBefore ?? 0) : 0,
    messageTokens: counted.messageTokens,
    messageCount: counted.messages,
  };
}

// The latest grounded request describes the current request's shape only while the chat is still
// grounded and the model still plans the window that request was planned for. After a model switch
// or changed input/output limits its reference counts and size are history: the meter keeps the source share
// (fitted to the current budget) but does not present the old request as the last one.
function currentGroundedRequest(
  lastPrompt: GroundedPromptContextWire | undefined,
  grounded: boolean,
  profile: ContextProfile,
  modelId: string,
): GroundedPromptContextWire | undefined {
  if (!grounded || lastPrompt === undefined) return undefined;
  return lastPrompt.modelId === modelId &&
    lastPrompt.contextWindowTokens === profile.maxInputTokens &&
    lastPrompt.inputBudgetTokens === profile.effectiveInputBudget &&
    lastPrompt.reservedOutputTokens === profile.reservedOutputTokens
    ? lastPrompt
    : undefined;
}

function groundedSourceEstimate(
  profile: ContextProfile,
  observed: GroundedPromptContextWire | undefined,
  current: GroundedPromptContextWire | undefined,
): ContextBreakdownInput["grounded"] {
  const lastPrompt =
    observed === undefined || current !== undefined
      ? observed
      : { ...observed, sentReferenceCount: 0, availableReferenceCount: 0 };
  const protectedHistory = recentGroundedHistoryReserve(profile);
  const sourceTokens = Math.min(
    lastPrompt?.sourceTokens ?? 0,
    profile.effectiveInputBudget - protectedHistory,
  );
  return {
    historyLaneTokens: profile.effectiveInputBudget - sourceTokens,
    lastPrompt: lastPrompt === undefined ? undefined : { ...lastPrompt, sourceTokens },
  };
}

function groundedStatusFields(
  lastPrompt: GroundedPromptContextWire | undefined,
  segments: NonNullable<ChatContextStatusWire["segments"]>,
): Pick<ChatContextStatusWire, "knowledgeSources" | "lastRequest"> {
  if (lastPrompt === undefined) return {};
  return {
    lastRequest: {
      promptTokens: lastPrompt.promptTokens,
      measured: lastPrompt.promptTokensMeasured,
      ...(lastPrompt.promptTokensMeasured && lastPrompt.estimatedPromptTokens !== undefined
        ? { estimatedTokens: lastPrompt.estimatedPromptTokens }
        : {}),
    },
    knowledgeSources: {
      tokens:
        segments.find((segment) => segment.id === "knowledge")?.tokens ?? lastPrompt.sourceTokens,
      sentReferenceCount: lastPrompt.sentReferenceCount,
      availableReferenceCount: lastPrompt.availableReferenceCount,
    },
  };
}

export function readChatContextStatus(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  correlationId?: string,
): ChatContextStatusWire {
  const loaded = loadHistoryCheckpoint({ ...deps, chatId, correlationId });
  return contextStatusWithCheckpoint(deps, chatId, modelId, correlationId, loaded);
}

function inspectConversationContext(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  profile: ContextProfile,
  loaded: LoadedHistoryCheckpoint,
): {
  readonly conversationProfile: ContextProfile;
  readonly checkpoint: ContextCompactionRecord | undefined;
  readonly counted: CountedHistory;
  readonly currentPrompt: GroundedPromptContextWire | undefined;
  readonly grounded: ContextBreakdownInput["grounded"];
} {
  const chat = deps.store.findChatById(chatId);
  const connected = chat !== undefined && hasGroundingScope(chat);
  // Only a conversation-wide checkpoint is durable, even while sources are attached.
  const checkpoint = checkpointForProfile(loaded, profile);
  const counted = countHistory(deps, chatId, profile, checkpoint, connected);
  const currentPrompt = currentGroundedRequest(
    counted.latestPromptContext,
    connected,
    profile,
    modelId,
  );
  const grounded = connected
    ? groundedSourceEstimate(profile, counted.latestPromptContext, currentPrompt)
    : undefined;
  const conversationProfile =
    grounded === undefined
      ? profile
      : groundedConversationLaneProfile(profile, grounded.historyLaneTokens);
  return { conversationProfile, checkpoint, counted, currentPrompt, grounded };
}

function protectedSkillStatus(
  deps: UiHandlerDeps,
  chatId: string,
  profile: ContextProfile,
): {
  readonly tokens: number;
  readonly wire: Pick<ChatContextStatusWire, "protectedSkill">;
} {
  const selected = deps.store.markdownSkills.selection(chatId);
  if (selected.skill === null) return { tokens: 0, wire: {} };
  const skill = deps.store.markdownSkills.resolve(selected.skill);
  const tokens = markdownSkillInstructionTokens(skill, profile);
  return {
    tokens,
    wire: {
      protectedSkill: {
        reference: selected.skill,
        selectionRevision: selected.revision,
        estimatedTokens: tokens,
      },
    },
  };
}

function connectorToolsStatus(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  profile: ContextProfile,
  correlationId: string | undefined,
): ChatConnectorTools {
  // A model switch can be measured before the chat saves the selection.
  const chat = deps.store.findChatById(chatId);
  return chatConnectorTools(
    deps,
    chat === undefined ? undefined : { ...chat, selectedModel: modelId },
    profile.tokenAccounting,
    correlationId,
  );
}

function connectorToolCount(tools: ChatConnectorTools): number {
  return tools.connectors.reduce((sum, connector) => sum + (connector.toolCount ?? 0), 0);
}

function windowFields(
  deps: UiHandlerDeps,
  modelId: string,
  profile: ContextProfile,
): Omit<
  ChatContextStatusWire,
  "modelId" | "estimatedInputTokens" | "canCompact" | "segments" | "autoCompactionAtTokens"
> {
  return {
    contextWindowTokens: profile.maxInputTokens,
    ...(profile.inputTokenLimit === undefined ? {} : { inputLimitTokens: profile.inputTokenLimit }),
    ...assumedWindowField(deps, modelId),
    inputBudgetTokens: profile.effectiveInputBudget,
    reservedOutputTokens: profile.reservedOutputTokens,
    safetyMarginTokens: profile.safetyMarginTokens,
  };
}

function instructionTokens(
  grounded: ContextBreakdownInput["grounded"],
  fixed: number,
  counted: CountedHistory,
): number {
  return Math.max(fixed, (grounded?.lastPrompt?.instructionTokens ?? 0) - counted.systemTokens);
}

function groundedBudgetFields(
  grounded: ContextBreakdownInput["grounded"],
  fixedRequestTokens: number,
): Pick<ChatContextStatusWire, "conversationInputBudgetTokens"> {
  if (grounded === undefined) return {};
  return {
    conversationInputBudgetTokens: Math.max(0, grounded.historyLaneTokens - fixedRequestTokens),
  };
}

function manualBudgetReached(
  counted: CountedHistory,
  profile: ContextProfile,
  fixed: number,
): boolean {
  return (
    counted.messages >= 2 &&
    counted.tokens + fixed >= profile.effectiveInputBudget * MANUAL_COMPACTION_THRESHOLD
  );
}

function contextStatusWithCheckpoint(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  correlationId: string | undefined,
  loaded: LoadedHistoryCheckpoint,
): ChatContextStatusWire {
  const profile = currentContextProfileForModel(deps, modelId) ?? DEFAULT_CONTEXT_PROFILE;
  const { conversationProfile, checkpoint, counted, currentPrompt, grounded } =
    inspectConversationContext(deps, chatId, modelId, profile, loaded);
  const protectedSkill = protectedSkillStatus(deps, chatId, profile);
  const tools = connectorToolsStatus(deps, chatId, modelId, profile, correlationId);
  const fixedRequestTokens = protectedSkill.tokens + tools.tokens;
  const pending = pendingCompaction(
    deps,
    chatId,
    conversationProfile,
    counted,
    correlationId,
    loaded,
    {
      fixedTokens: instructionTokens(grounded, fixedRequestTokens, counted),
      grounded: grounded !== undefined,
    },
  );
  const breakdown = contextBreakdown({
    profile,
    protectedSkillTokens: protectedSkill.tokens,
    toolDefinitions: { tokens: tools.tokens, count: connectorToolCount(tools) },
    conversation: pending?.conversation ?? storedConversation(counted, checkpoint),
    grounded,
  });
  return {
    modelId,
    ...protectedSkill.wire,
    ...(tools.connectors.length === 0 ? {} : { connectors: tools.connectors }),
    ...windowFields(deps, modelId, profile),
    estimatedInputTokens: breakdown.usedTokens,
    canCompact: manualBudgetReached(counted, profile, fixedRequestTokens),
    ...checkpointSavings(checkpoint, counted),
    ...(pending === undefined ? {} : { pendingCompaction: pending.wire }),
    ...groundedStatusFields(currentPrompt, breakdown.segments),
    segments: breakdown.segments,
    autoCompactionAtTokens: breakdown.autoCompactionAtTokens,
    ...groundedBudgetFields(grounded, fixedRequestTokens),
  };
}

function compactionProjection(
  deps: UiHandlerDeps,
  chatId: string,
  profile: ContextProfile,
  budget: number,
  correlationId: string | undefined,
  loadedCheckpoint: LoadedHistoryCheckpoint,
): ConversationCompactionOutcome | undefined {
  const snapshot = captureChatHistoryWithCheckpoint({
    store: deps.store,
    evidenceStore: deps.evidenceStore,
    chatId,
    currentUserMessageId: "",
    profile,
    redactionSecrets: currentRedactionSecrets(deps),
    correlationId,
    loadedCheckpoint,
  });
  try {
    return conversationForGatewayWithCompaction(snapshot.history, {
      contextProfile: profile,
      effectiveInputBudget: budget,
      earlierCompaction: snapshot.earlierCompaction,
      redactionSecrets: currentRedactionSecrets(deps),
      // The stored history holds no current request: like the send path's history prefix, even
      // its newest turn may be summarized — an answer larger than the window must not pin it.
      preserveNewestTurn: false,
      contentRedaction: deploymentContentPolicy(deps),
    });
  } catch (error) {
    if (error instanceof ContextOverflowError) return undefined;
    throw error;
  }
}

function manualCompactionBudget(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  correlationId: string,
): { readonly profile: ContextProfile; readonly budget: number } {
  const modelProfile = currentContextProfileForModel(deps, modelId) ?? DEFAULT_CONTEXT_PROFILE;
  const fixedTokens =
    protectedSkillStatus(deps, chatId, modelProfile).tokens +
    connectorToolsStatus(deps, chatId, modelId, modelProfile, correlationId).tokens;
  return {
    profile: modelProfile,
    budget: Math.floor(
      Math.max(0, modelProfile.effectiveInputBudget - fixedTokens) * AUTOMATIC_COMPACTION_TARGET,
    ),
  };
}

function manualCompactionCandidate(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  correlationId: string,
  loadedCheckpoint: LoadedHistoryCheckpoint,
  enabled: boolean,
): ContextCompactionRecord | undefined {
  const { profile, budget } = manualCompactionBudget(deps, chatId, modelId, correlationId);
  const snapshot = captureChatHistoryWithCheckpoint({
    store: deps.store,
    evidenceStore: deps.evidenceStore,
    chatId,
    currentUserMessageId: "",
    profile,
    redactionSecrets: currentRedactionSecrets(deps),
    correlationId,
    loadedCheckpoint,
  });
  if (!enabled) return undefined;
  // Fit all remaining history once. Repeatedly targeting 70% of the current stored size makes
  // each click remove another prefix instead of completing the user's maintenance request.
  const checkpoint = checkpointForProfile(loadedCheckpoint, profile);
  const stored = countHistory(deps, chatId, profile, checkpoint).tokens;
  try {
    const outcome = conversationForGatewayWithCompaction(snapshot.history, {
      contextProfile: profile,
      effectiveInputBudget: budget,
      earlierCompaction: snapshot.earlierCompaction,
      redactionSecrets: currentRedactionSecrets(deps),
      preserveNewestTurn: false,
      compactAllHistory: true,
      contentRedaction: deploymentContentPolicy(deps),
    });
    const record = stampHistoryRevision(
      outcome.compaction,
      snapshot.historyRevision ?? 0,
      profile.maxInputTokens,
      profile.effectiveInputBudget,
    );
    const after = countGatewayPromptTokens({ messages: outcome.messages }, profile.tokenAccounting);
    return record !== undefined && after < stored ? record : undefined;
  } catch (error) {
    if (error instanceof ContextOverflowError) return undefined;
    throw error;
  }
}

export function compactChatContext(
  deps: UiHandlerDeps,
  chatId: string,
  modelId: string,
  correlationId: string,
): ChatContextStatusWire {
  const startedAt = Date.now();
  const loaded = loadHistoryCheckpoint({ ...deps, chatId, correlationId });
  const before = contextStatusWithCheckpoint(deps, chatId, modelId, correlationId, loaded);
  const compaction = manualCompactionCandidate(
    deps,
    chatId,
    modelId,
    correlationId,
    loaded,
    before.canCompact,
  );
  if (compaction === undefined) {
    logChatContextManagement("unchanged", before, 0, correlationId);
    return { ...before, canCompact: false };
  }
  return finishManualCompaction(
    deps,
    {
      compaction,
      chatId,
      modelId,
      messageCount: deps.store.countMessages(chatId),
      startedAt,
      finishedAt: Date.now(),
      correlationId,
    },
    before,
    loaded,
  );
}

function finishManualCompaction(
  deps: UiHandlerDeps,
  input: ChatCompactionEvidenceInput & {
    readonly compaction: ContextCompactionRecord;
    readonly correlationId: string;
  },
  before: ChatContextStatusWire,
  loaded: LoadedHistoryCheckpoint,
): ChatContextStatusWire {
  const { compaction, chatId, modelId, correlationId } = input;
  try {
    persistRequiredChatContinuityCheckpoint(
      deps,
      { compaction, chatId, modelId, correlationId },
      loaded,
    );
  } catch (error) {
    logChatContextManagement("failed", before, 0, correlationId);
    const failure =
      error instanceof Error
        ? error
        : new UiStoreError("INTERNAL", "Context storage is unavailable. Please retry.", 503);
    logChatContextFailure(failure, correlationId);
    throw failure;
  }
  persistChatCompactionEvidence(deps, input);
  const after = readChatContextStatus(deps, chatId, modelId, correlationId);
  if (after.compaction?.messagesCompacted !== compaction.itemsBefore) {
    logChatContextManagement("failed", before, 0, correlationId);
    const error = new UiStoreError("INTERNAL", "Context compaction could not be saved.", 500);
    logChatContextFailure(error, correlationId);
    throw error;
  }
  // The compaction record states what the conversation saved; the readings also carry sources.
  logChatContextManagement(
    "compacted",
    after,
    Math.max(0, compaction.tokensBefore - compaction.tokensAfter),
    correlationId,
  );
  return after;
}
