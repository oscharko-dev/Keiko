import type { ChatCutAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import { cutAnswerIds } from "./chat-cut-answers.js";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  loadChatContinuityCheckpoint,
  type CheckpointLoadDisposition,
} from "./chat-compaction-resurfacing.js";
import type { ContextCompactionRecord, ContextProfile } from "@oscharko-dev/keiko-contracts";
import {
  CONTEXT_ENGINEERING_SCHEMA_VERSION,
  countContextTokensForSegments,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  buildStructuredCompactionDigest,
  mergeHistoryDigests,
  type CompactionDigest,
} from "@oscharko-dev/keiko-workflows/context-budget";
import type { ChatMessage, UiStore } from "./store/index.js";
import { logChatContinuityCheckpoint } from "./chat-continuity-log.js";
import { priorTurnExchanges } from "./chat-tool-history.js";
import { usableGatewayTurns } from "./conversation-gateway.js";
import {
  boundedConversationSourceSpans,
  countConversationCheckpointTokens,
} from "./conversation-compaction.js";
import { logChatHistoryCapture, type CheckpointDisposition } from "./chat-continuity-log.js";

export interface GatewayHistorySnapshot {
  readonly history: readonly ChatMessage[];
  readonly currentUserMessageId: string;
  readonly historyRevision?: number | undefined;
  readonly earlierCompaction?: ContextCompactionRecord | undefined;
  readonly rehydratedContext?: string | undefined;
}

export interface LoadedHistoryCheckpoint {
  readonly record: ContextCompactionRecord | undefined;
  readonly disposition: CheckpointLoadDisposition;
  readonly generation?: number;
}

interface HistoryCheckpointInput {
  readonly store: UiStore;
  readonly evidenceStore: EvidenceStore;
  readonly chatId: string;
  readonly correlationId?: string | undefined;
}

interface CheckpointCaptureInput extends HistoryCheckpointInput {
  readonly currentUserMessageId: string;
  readonly profile: ContextProfile;
  readonly redactionSecrets: readonly string[];
  readonly loadedCheckpoint?: LoadedHistoryCheckpoint;
}

/** Reuse only within a synchronous read phase; reload after checkpoint persistence. */
export function loadHistoryCheckpoint(input: HistoryCheckpointInput): LoadedHistoryCheckpoint {
  try {
    const checkpoint = input.store.readChatContinuityCheckpoint(input.chatId);
    const presentOutcome = checkpoint?.record === undefined ? "invalid" : "available";
    logChatContinuityCheckpoint(
      {
        operation: "read",
        outcome: checkpoint === undefined ? "missing" : presentOutcome,
        ...(checkpoint === undefined ? {} : { generation: checkpoint.generation }),
      },
      input.correlationId,
    );
    if (checkpoint !== undefined)
      return {
        record: checkpoint.record,
        disposition: checkpoint.record === undefined ? "read-failed" : "available",
        generation: checkpoint.generation,
      };
  } catch {
    logChatContinuityCheckpoint({ operation: "read", outcome: "failed" }, input.correlationId);
    return { record: undefined, disposition: "read-failed" };
  }
  let checkpointDisposition: CheckpointLoadDisposition = "none";
  const checkpoint = loadChatContinuityCheckpoint(
    input.evidenceStore,
    input.chatId,
    input.store.chatHistoryRevision(input.chatId),
    input.correlationId,
    (disposition) => {
      checkpointDisposition = disposition;
    },
  );
  return { record: checkpoint, disposition: checkpointDisposition };
}

/** Load the unfiltered checkpoint so every caller retains its actual capture disposition. */
export function captureChatHistoryWithCheckpoint(
  input: CheckpointCaptureInput,
): GatewayHistorySnapshot {
  const loaded = input.loadedCheckpoint ?? loadHistoryCheckpoint(input);
  return captureChatHistory(
    input.store,
    input.chatId,
    input.currentUserMessageId,
    input.profile,
    input.redactionSecrets,
    loaded.record,
    { correlationId: input.correlationId, checkpointDisposition: loaded.disposition },
  );
}

interface HistoryAccumulator {
  readonly units: ChatMessage[][];
  tokens: number;
  compactedCount: number;
  compactedTokens: number;
  digest: CompactionDigest;
  modelSummary: ContextCompactionRecord["modelSummary"];
  sourceSpans: NonNullable<ContextCompactionRecord["sourceSpans"]>[number][];
  throughMessageId: string | undefined;
  unitsVisited: number;
  omittedReadCount: number;
  timestampTies: number;
  previousAnchor?: number | undefined;
  checkpointDisposition: CheckpointDisposition;
}

export interface HistoryCaptureOptions {
  readonly correlationId?: string | undefined;
  readonly checkpointDisposition?: CheckpointLoadDisposition | undefined;
}

// The database visitor retains canonical turn eligibility and reads bounded pages. Keep a bounded
// verbatim tail and fold every older eligible turn into the existing structured compaction record.
// A count-based read cap must never silently discard a budget-safe turn before compaction sees it.
export function captureChatHistory(
  store: UiStore,
  chatId: string,
  currentUserMessageId: string,
  profile: ContextProfile,
  redactionSecrets: readonly string[],
  suppliedCheckpoint?: ContextCompactionRecord,
  options: HistoryCaptureOptions = {},
): GatewayHistorySnapshot {
  const historyRevision = store.chatHistoryRevision(chatId);
  const checkpoint =
    suppliedCheckpoint?.conversationCoverage?.historyRevision === historyRevision
      ? suppliedCheckpoint
      : undefined;
  const state = emptyHistoryAccumulator();
  state.checkpointDisposition = initialCheckpointDisposition(
    suppliedCheckpoint,
    checkpoint,
    profile,
    options,
  );
  store.visitGatewayMessageUnits(
    chatId,
    currentUserMessageId,
    historyUnitVisitor(state, checkpoint, currentUserMessageId, profile, redactionSecrets),
  );
  state.units.reverse();
  const history = state.units.flat();
  logChatHistoryCapture(
    {
      historyRevision,
      checkpointDisposition: state.checkpointDisposition,
      unitsVisited: state.unitsVisited,
      ...(state.timestampTies > 0 ? { timestampTies: state.timestampTies } : {}),
      foldedItems: state.compactedCount,
      retainedItems: history.length,
      ...(state.omittedReadCount > 0 ? { omittedReadCount: state.omittedReadCount } : {}),
      contextWindowTokens: profile.maxInputTokens,
      effectiveInputBudgetTokens: profile.effectiveInputBudget,
      ...checkpointBudgetEvidence(checkpoint),
    },
    options.correlationId,
  );
  return {
    history,
    currentUserMessageId,
    historyRevision,
    earlierCompaction: stampProfileBudget(earlierRecord(state, profile), historyRevision, profile),
  };
}

function checkpointBudgetEvidence(checkpoint: ContextCompactionRecord | undefined): {
  readonly checkpointInputBudgetTokens?: number;
} {
  const tokens = checkpoint?.conversationCoverage?.effectiveInputBudget;
  return tokens === undefined ? {} : { checkpointInputBudgetTokens: tokens };
}

function recordHistoryVisit(state: HistoryAccumulator, unit: readonly ChatMessage[]): void {
  state.unitsVisited += 1;
  for (const entry of unit) {
    const exchanges = entry.toolTranscript?.exchanges;
    if (exchanges !== undefined)
      state.omittedReadCount += exchanges.length - priorTurnExchanges(exchanges).length;
  }
  const timestamp = unit[0]?.timestamp;
  if (timestamp !== undefined && timestamp === state.previousAnchor) state.timestampTies += 1;
  state.previousAnchor = timestamp;
}

function historyUnitVisitor(
  state: HistoryAccumulator,
  checkpoint: ContextCompactionRecord | undefined,
  currentUserMessageId: string,
  profile: ContextProfile,
  redactionSecrets: readonly string[],
): (unit: readonly ChatMessage[]) => boolean | undefined {
  return (unit) => {
    recordHistoryVisit(state, unit);
    const boundary = unit.findIndex(
      (message) => message.id === checkpoint?.conversationCoverage?.throughMessageId,
    );
    if (boundary >= 0 && unit.some((message) => message.id === currentUserMessageId))
      state.checkpointDisposition = "current-turn-protected";
    if (
      checkpoint !== undefined &&
      boundary >= 0 &&
      !unit.some((message) => message.id === currentUserMessageId) &&
      shouldRestoreCheckpoint(state, checkpoint, profile)
    ) {
      const afterBoundary = rowsAfterCheckpoint(unit, boundary);
      if (afterBoundary.length > 0)
        consumeHistoryUnit(state, afterBoundary, currentUserMessageId, profile, redactionSecrets);
      restoreCheckpoint(state, checkpoint);
      state.checkpointDisposition = "restored";
      return false;
    }
    consumeHistoryUnit(state, unit, currentUserMessageId, profile, redactionSecrets);
    return undefined;
  };
}

// The question of a cut answer holds its record (#4885). Where the checkpoint ends between the two,
// the whole turn stays, so that the answer is not read as finished.
function rowsAfterCheckpoint(
  unit: readonly ChatMessage[],
  boundary: number,
): readonly ChatMessage[] {
  const after = unit.slice(boundary + 1);
  const records = (user: ChatMessage): readonly ChatCutAnswer[] | undefined =>
    user.toolTranscript?.cutAnswers;
  const marked = cutAnswerIds(unit, records);
  const still = cutAnswerIds(after, records);
  return after.some((row) => marked.has(row.id) && !still.has(row.id)) ? unit : after;
}

function initialCheckpointDisposition(
  supplied: ContextCompactionRecord | undefined,
  checkpoint: ContextCompactionRecord | undefined,
  profile: ContextProfile,
  options: HistoryCaptureOptions,
): CheckpointDisposition {
  if (supplied !== undefined && checkpoint === undefined) return "revision-mismatch";
  if (checkpoint === undefined)
    return options.checkpointDisposition === "available"
      ? "none"
      : (options.checkpointDisposition ?? "none");
  return expandedCheckpointDisposition(checkpoint, profile);
}

function expandedCheckpointDisposition(
  checkpoint: ContextCompactionRecord,
  profile: ContextProfile,
): CheckpointDisposition {
  const originalBudget = checkpoint.conversationCoverage?.effectiveInputBudget;
  if (originalBudget !== undefined && profile.effectiveInputBudget <= originalBudget)
    return "boundary-missing";
  const originalWindow = checkpoint.conversationCoverage?.contextWindowTokens;
  if (originalWindow !== undefined && profile.maxInputTokens > originalWindow)
    return "window-expanded";
  return originalBudget === undefined ? "boundary-missing" : "input-budget-expanded";
}

function consumeHistoryUnit(
  state: HistoryAccumulator,
  unit: readonly ChatMessage[],
  currentUserMessageId: string,
  profile: ContextProfile,
  redactionSecrets: readonly string[],
): void {
  const turns = usableGatewayTurns(unit);
  const tokens = countContextTokensForSegments(
    turns.map((turn) => turn.content),
    profile.tokenAccounting,
  );
  if (
    unit.some((message) => message.id === currentUserMessageId) ||
    (state.compactedCount === 0 && state.tokens + tokens <= profile.effectiveInputBudget)
  ) {
    state.units.push([...unit]);
    state.tokens += tokens;
    return;
  }
  const finished = turns.filter((turn) => turn.cut !== true);
  const older = buildStructuredCompactionDigest({ entries: finished, redactionSecrets });
  state.throughMessageId ??= unit.at(-1)?.id;
  state.digest = mergeHistoryDigests(older, state.digest);
  state.compactedCount += turns.length;
  state.compactedTokens += tokens;
  state.sourceSpans.unshift(
    ...turns.map((turn) => ({ kind: "message" as const, stableId: turn.stableId })),
  );
  state.sourceSpans = [...boundedConversationSourceSpans(state.sourceSpans)];
}

function restoreCheckpoint(state: HistoryAccumulator, record: ContextCompactionRecord): void {
  state.modelSummary = record.modelSummary;
  state.digest = mergeHistoryDigests(record, state.digest);
  state.compactedCount += record.itemsBefore;
  state.compactedTokens += record.tokensBefore;
  state.throughMessageId ??= record.conversationCoverage?.throughMessageId;
  state.sourceSpans.unshift(...boundedConversationSourceSpans(record.sourceSpans ?? []));
  state.sourceSpans = [...boundedConversationSourceSpans(state.sourceSpans)];
}

function earlierRecord(
  state: HistoryAccumulator,
  profile: ContextProfile,
): ContextCompactionRecord | undefined {
  if (state.compactedCount === 0) return undefined;
  const record: ContextCompactionRecord = {
    schemaVersion: CONTEXT_ENGINEERING_SCHEMA_VERSION,
    laneId: "history-summary",
    reason: "paged history exceeded the verbatim token budget",
    itemsBefore: state.compactedCount,
    itemsAfter: 1,
    tokensBefore: state.compactedTokens,
    tokensAfter: 0,
    orderedAt: state.compactedCount,
    sourceSpans: state.sourceSpans,
    ...state.digest,
    ...(state.modelSummary === undefined ? {} : { modelSummary: state.modelSummary }),
    ...(state.throughMessageId === undefined
      ? {}
      : {
          conversationCoverage: {
            version: 1 as const,
            throughMessageId: state.throughMessageId,
            historyRevision: 0,
          },
        }),
  };
  return {
    ...record,
    tokensAfter: countConversationCheckpointTokens(record, profile.tokenAccounting),
  };
}

export function stampHistoryRevision(
  record: ContextCompactionRecord | undefined,
  historyRevision: number,
  contextWindowTokens?: number,
  effectiveInputBudget?: number,
): ContextCompactionRecord | undefined {
  return record?.conversationCoverage === undefined
    ? record
    : {
        ...record,
        conversationCoverage: {
          ...record.conversationCoverage,
          historyRevision,
          ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
          ...(effectiveInputBudget === undefined ? {} : { effectiveInputBudget }),
        },
      };
}

function shouldRestoreCheckpoint(
  state: HistoryAccumulator,
  record: ContextCompactionRecord,
  profile: ContextProfile,
): boolean {
  const originalWindow = record.conversationCoverage?.contextWindowTokens;
  if (originalWindow !== undefined) return checkpointFitsProfile(record, profile);
  return state.tokens + record.tokensBefore > profile.effectiveInputBudget;
}

function emptyHistoryAccumulator(): HistoryAccumulator {
  return {
    units: [],
    tokens: 0,
    compactedCount: 0,
    compactedTokens: 0,
    digest: {},
    sourceSpans: [],
    throughMessageId: undefined,
    modelSummary: undefined,
    unitsVisited: 0,
    omittedReadCount: 0,
    timestampTies: 0,
    checkpointDisposition: "none",
  };
}

/** Legacy checkpoints retain their window-only identity until a current capture stamps the budget. */
export function checkpointFitsProfile(
  record: ContextCompactionRecord,
  profile: ContextProfile,
): boolean {
  const coverage = record.conversationCoverage;
  if (coverage?.contextWindowTokens === undefined) return false;
  return coverage.effectiveInputBudget === undefined
    ? profile.maxInputTokens <= coverage.contextWindowTokens
    : profile.effectiveInputBudget <= coverage.effectiveInputBudget;
}

function stampProfileBudget(
  record: ContextCompactionRecord | undefined,
  historyRevision: number,
  profile: ContextProfile,
): ContextCompactionRecord | undefined {
  return stampHistoryRevision(
    record,
    historyRevision,
    profile.maxInputTokens,
    profile.effectiveInputBudget,
  );
}
