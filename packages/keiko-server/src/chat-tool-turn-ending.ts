import {
  CHAT_TURN_END_RECEIPTS_MAX,
  chatTurnEndAnswerFingerprint,
  type ChatToolExchange,
  type ChatToolTurnEnd,
  type ChatToolTurnEndReason,
  type ChatTurnEndReceipt,
  type GroundedUncertainty,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  ERROR_CODES,
  GatewayError,
  GatewayToolCatalogError,
  TimeoutError,
} from "@oscharko-dev/keiko-model-gateway";
import { JIRA_CATALOG_DISCOVERY_TOOLS } from "@oscharko-dev/keiko-connectors/jira-discovery";
import { foldToolOperationName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { JIRA_MANAGED_READ_TOOLS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  CONNECTED_FOLDER_FILES_TOOL,
  CONNECTED_FOLDER_GIT_READ_TOOL,
  CONNECTED_FOLDER_GIT_WRITE_TOOL,
} from "./connectedFolderToolName.js";
import {
  KNOWLEDGE_DOCUMENTS_TOOL,
  KNOWLEDGE_REQUIREMENTS_TOOL,
  KNOWLEDGE_REVIEW_TOOL,
} from "./requirementsToolName.js";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { ServerLogSink } from "./observability/index.js";
import { CatalogDispatchFault } from "./tool-catalog/catalogToolErrors.js";
import { BATCH_DRAFT_SKIP_REASONS, type BatchDraftSkipReason } from "./chat-tool-batch-draft.js";
import {
  chatToolDraftReceipts,
  chatToolIssueKey,
  type ChatToolDraftReceipt,
} from "./chat-tool-receipts.js";

/**
 * How an accepted Chat tool turn ended before the model gave its own answer (#4175). The answer
 * that replaces it is built from the stored tool transcript, never from the model, so it names
 * exactly the writes Jira acknowledged.
 */
export type { ChatToolTurnEndReason };
/**
 * A turn that ended without any answer of its own (#4355). `deadline-cancelled`: the deadline fired and
 * no exchange had settled. `request-aborted`: the request signal aborted, which is a person's Stop or a
 * dropped connection; the server cannot tell the two apart, so they share one closed word.
 */
export type ChatToolTurnCancelReason = "deadline-cancelled" | "request-aborted";
const REASON_TEXT: Readonly<Record<ChatToolTurnEndReason, string>> = {
  "budget-exhausted": "this turn used up its tool-call budget",
  deadline: "this turn reached its time limit",
  "authority-invalid": "the Chat's mode, sources or connection changed",
  "authentication-failed":
    "Jira authentication failed. The token may have expired or been revoked: open the Knowledge Pods hub, replace the token and verify the connection",
  "tool-failure": "a tool call could not be settled",
  "output-exhausted": "the model ran out of output budget",
  "context-overflow": "the conversation no longer fits the model's context window",
  // The model named an action this chat did not offer, twice (the turn allows one correction):
  // not a failed request, so the person is told what happened and what to do.
  "tool-not-offered":
    "the model asked for an action that is not available in this chat. Ask again, or name the action you want",
  "model-failure": "the model request failed",
};

function dispatchReason(error: CatalogDispatchFault): ChatToolTurnEndReason {
  if (error.status === "timeout") return "deadline";
  if (error.reason === "budget-exhausted") return "budget-exhausted";
  return error.reason === "authority-invalid" ? "authority-invalid" : "tool-failure";
}
function gatewayReason(error: GatewayError): ChatToolTurnEndReason {
  if (error.code === ERROR_CODES.OUTPUT_EXHAUSTED) return "output-exhausted";
  if (error.code === ERROR_CODES.CONTEXT_OVERFLOW) return "context-overflow";
  return error instanceof TimeoutError ? "deadline" : "model-failure";
}
// A human stop stays a cancellation, and a caller attempt/cap refusal keeps its own nonretryable
// 403 contract (AGENTS.md §8): neither is a turn that merely ran out of room.
const KEPT_GATEWAY_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.CANCELLED,
  ERROR_CODES.ATTEMPT_ADMISSION_DENIED,
]);
/**
 * Undefined when the failure is not one a partial answer may replace (for example a human stop).
 * An attempt refusal is the turn's own budget end only when its envelope refused the attempt; a
 * cap the caller supplied keeps the 403 contract.
 */
export function chatToolTurnEndReason(
  error: unknown,
  turn: { readonly envelopeRefusedAttempt?: boolean } = {},
): ChatToolTurnEndReason | undefined {
  if (error instanceof CatalogDispatchFault) return dispatchReason(error);
  if (!(error instanceof GatewayError)) return undefined;
  if (error instanceof GatewayToolCatalogError && error.unofferedName !== undefined)
    return "tool-not-offered";
  if (error.code === ERROR_CODES.ATTEMPT_ADMISSION_DENIED && turn.envelopeRefusedAttempt === true)
    return "budget-exhausted";
  return KEPT_GATEWAY_CODES.has(error.code) ? undefined : gatewayReason(error);
}

interface Tally {
  readonly succeeded: ChatTurnEndReceipt[];
  readonly unconfirmed: ChatTurnEndReceipt[];
  /** Started but never settled: the call may have reached Jira before bookkeeping failed. */
  readonly unsettled: ChatTurnEndReceipt[];
  /** Draft items Jira refused, or that an earlier failed or uncertain item kept from being sent. */
  readonly notDone: ChatTurnEndReceipt[];
  reads: number;
  refused: number;
}
function receipt(exchange: ChatToolExchange): ChatTurnEndReceipt {
  const key = chatToolIssueKey(exchange.result?.data);
  return key === undefined ? { tool: exchange.call.name } : { tool: exchange.call.name, key };
}
function countDraftItem(
  result: Tally,
  item: ChatToolDraftReceipt,
  entry: ChatTurnEndReceipt,
): void {
  if (item.state === "created" || item.state === "existing") result.succeeded.push(entry);
  else if (item.state === "uncertain") result.unconfirmed.push(entry);
  else if (item.state === "failed") {
    result.refused++;
    result.notDone.push(entry);
  }
  // A skipped item was blocked by a failed or uncertain one and a pending item never started
  // before the run's time ended; only an excluded item is deselected.
  else if (item.state === "skipped" || item.state === "pending") result.notDone.push(entry);
}
/** A backlog draft reports each item: created or reconciled items completed, uncertain ones sent. */
function countDraft(result: Tally, exchange: ChatToolExchange): boolean {
  const items = chatToolDraftReceipts(exchange);
  if (items === undefined) return false;
  for (const [index, item] of items.entries()) {
    countDraftItem(result, item, {
      tool: exchange.call.name,
      ...(item.issueKey === undefined ? { item: index + 1 } : { key: item.issueKey }),
      state: item.state,
    });
  }
  return true;
}
// The connected folder's and the GitHub write tool record no mutation outcome.
const UNRECORDED_WRITE_TOOLS: ReadonlySet<string> = new Set(
  [CONNECTED_FOLDER_GIT_WRITE_TOOL, "github.write"].map(foldToolOperationName),
);
function completedUnrecordedWrite(exchange: ChatToolExchange): boolean {
  return (
    exchange.result?.status === "completed" &&
    UNRECORDED_WRITE_TOOLS.has(foldToolOperationName(exchange.call.name))
  );
}
/**
 * A Git or GitHub write that may have happened: GitHub names it `outcome-unknown`, and the connected
 * folder's Git write settles `failed` only after its approved command started. Calling it failed
 * would invite the person to repeat it.
 */
function uncertainUnrecordedWrite(exchange: ChatToolExchange): boolean {
  const data = exchange.result?.data as
    { readonly outcome?: unknown; readonly reason?: unknown } | undefined;
  if (data?.reason === "outcome-unknown") return true;
  return (
    data?.outcome === "failed" &&
    foldToolOperationName(exchange.call.name) ===
      foldToolOperationName(CONNECTED_FOLDER_GIT_WRITE_TOOL)
  );
}
function count(result: Tally, exchange: ChatToolExchange): void {
  const outcome = exchange.mutationOutcome;
  if (exchange.result === undefined) result.unsettled.push({ tool: exchange.call.name });
  else if (countDraft(result, exchange)) return;
  else if (outcome === "succeeded" || completedUnrecordedWrite(exchange))
    result.succeeded.push(receipt(exchange));
  else if (
    outcome === "succeeded-unconfirmed" ||
    outcome === "unknown" ||
    uncertainUnrecordedWrite(exchange)
  )
    result.unconfirmed.push(receipt(exchange));
  else if (outcome === undefined && exchange.result.status === "completed") result.reads++;
  else result.refused++;
}
function tally(exchanges: readonly ChatToolExchange[]): Tally {
  const result: Tally = {
    succeeded: [],
    unconfirmed: [],
    unsettled: [],
    notDone: [],
    reads: 0,
    refused: 0,
  };
  for (const exchange of exchanges) count(result, exchange);
  return result;
}
/** The turn acknowledged a write, or may have: its answer has something to report. */
export function chatToolTurnHoldsWrite(exchanges: readonly ChatToolExchange[]): boolean {
  const { succeeded, unconfirmed } = tally(exchanges);
  return succeeded.length + unconfirmed.length > 0;
}
// The tools that are known to change nothing, by their one folded spelling. Git, GitHub and MCP
// writes leave no mutation outcome, so a turn is never judged by what it recorded: any name not
// listed here may have written.
const READ_ONLY_CHAT_TOOLS: ReadonlySet<string> = new Set(
  [
    ...JIRA_MANAGED_READ_TOOLS.filter((name) => !name.startsWith("jira.draft")),
    ...JIRA_CATALOG_DISCOVERY_TOOLS,
    CONNECTED_FOLDER_FILES_TOOL,
    CONNECTED_FOLDER_GIT_READ_TOOL,
    KNOWLEDGE_DOCUMENTS_TOOL,
    KNOWLEDGE_REQUIREMENTS_TOOL,
    KNOWLEDGE_REVIEW_TOOL,
    "github.describe",
    "github.discover",
    "github.pull-request",
    "github.pull-requests",
    "github.read",
    "github.review-queue",
  ].map(foldToolOperationName),
);
/** Every call of the turn settled as a known read; false as soon as one may have changed something. */
export function chatToolTurnOnlyRead(exchanges: readonly ChatToolExchange[]): boolean {
  return exchanges.every(
    (exchange) =>
      exchange.result !== undefined &&
      exchange.mutationOutcome === undefined &&
      READ_ONLY_CHAT_TOOLS.has(foldToolOperationName(exchange.call.name)),
  );
}
/** One receipt line of the English answer; a keyless draft item is named by its position. */
function receiptLine(entry: ChatTurnEndReceipt): string {
  const subject =
    entry.key ?? (entry.item === undefined ? "" : `(item ${String(entry.item)}, no key)`);
  const named = subject === "" ? entry.tool : `${entry.tool} ${subject}`;
  return entry.state === undefined ? named : `${named} (${entry.state})`;
}
function bullets(title: string, entries: readonly ChatTurnEndReceipt[]): string[] {
  return entries.length === 0
    ? []
    : [title, ...entries.map((entry) => `- ${receiptLine(entry)}`), ""];
}
function bounded(entries: readonly ChatTurnEndReceipt[]): readonly ChatTurnEndReceipt[] {
  return entries.slice(0, CHAT_TURN_END_RECEIPTS_MAX);
}
function omitted(entries: readonly ChatTurnEndReceipt[]): number {
  return Math.max(0, entries.length - CHAT_TURN_END_RECEIPTS_MAX);
}

/**
 * The ending of a turn as closed facts the Chat words in the person's language (#4355): the same
 * reason the log line records and the same receipts the English answer lists.
 */
export function chatToolTurnEnd(
  exchanges: readonly ChatToolExchange[],
  reason: ChatToolTurnEndReason,
): ChatToolTurnEnd {
  const counts = tally(exchanges);
  return {
    reason,
    // Bound to the stored English ending, which is built from the same tally and reason.
    answer: chatTurnEndAnswerFingerprint(chatToolTurnPartialAnswer(exchanges, reason)),
    completed: bounded(counts.succeeded),
    unconfirmed: bounded(counts.unconfirmed),
    unsettled: bounded(counts.unsettled),
    notDone: bounded(counts.notDone),
    moreCount:
      omitted(counts.succeeded) +
      omitted(counts.unconfirmed) +
      omitted(counts.unsettled) +
      omitted(counts.notDone),
    readCount: counts.reads,
    refusedCount: counts.refused,
  };
}

/** The deterministic answer of a turn that ended early; it repeats only Keiko's own receipts. */
export function chatToolTurnPartialAnswer(
  exchanges: readonly ChatToolExchange[],
  reason: ChatToolTurnEndReason,
): string {
  const counts = tally(exchanges);
  return [
    `This request was not finished: ${REASON_TEXT[reason]}.`,
    "",
    ...bullets("Completed in this turn:", counts.succeeded),
    ...bullets("Sent but not confirmed — check these before retrying:", counts.unconfirmed),
    ...bullets("Started but not settled — check these before retrying:", counts.unsettled),
    ...bullets(
      "Not done — refused by Jira, blocked by an earlier item, or not started in time:",
      counts.notDone,
    ),
    `Reads completed: ${String(counts.reads)}. Refused or failed tool calls: ${String(counts.refused)}.`,
    "",
    "The rest of the request was not done. Send a follow-up message to continue from here; completed writes are not repeated unless you ask for them again.",
  ].join("\n");
}

const COUNT_FIELD = {
  type: "integer",
  dataClass: "count",
  required: true,
} as const;

const TURN_ENDED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.tool-turn.ended",
  category: "process",
  owner: "keiko-server",
  emitter: "chat-tool-turn-ending.recordChatToolTurnEnded",
  fields: {
    messageDigest: {
      type: "string",
      dataClass: "digest",
      required: true,
      maxLength: 64,
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      // A literal list: the registry resolves a closed object literal. A test pins it to the
      // shared vocabulary in keiko-contracts.
      values: [
        "budget-exhausted",
        "deadline",
        "authority-invalid",
        "authentication-failed",
        "tool-failure",
        "output-exhausted",
        "context-overflow",
        "tool-not-offered",
        "model-failure",
        "deadline-cancelled",
        "request-aborted",
      ],
    },
    exchangeCount: COUNT_FIELD,
    succeededWriteCount: COUNT_FIELD,
    unconfirmedWriteCount: COUNT_FIELD,
    unsettledCount: COUNT_FIELD,
    readCount: COUNT_FIELD,
    refusedCount: COUNT_FIELD,
    maxToolCalls: COUNT_FIELD,
    maxRuntimeMs: { type: "integer", dataClass: "duration", required: true },
    completeness: {
      type: "string",
      dataClass: "completeness-state",
      required: true,
    },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-tool-transcript"],
  proofIds: ["chat.tool-turn.ended.line"],
  releaseImpact: "minor",
});

/** Body-free: the reason, the counts and the envelope bounds; never a tool name, key or text. */
export function recordChatToolTurnEnded(
  log: ServerLogSink,
  input: {
    readonly correlationId: string;
    readonly messageId: string;
    readonly reason: ChatToolTurnEndReason | ChatToolTurnCancelReason;
    readonly exchanges: readonly ChatToolExchange[];
    readonly budget: {
      readonly maxToolCalls: number;
      readonly maxRuntimeMs: number;
    };
  },
): void {
  const counts = tally(input.exchanges);
  try {
    log.write(
      activityLogEvent(
        TURN_ENDED,
        // A person's stop or a dropped connection is a routine ending, not a warning; every other
        // ending is a turn that ran out of room or time.
        {
          correlationId: input.correlationId,
          level: input.reason === "request-aborted" ? "info" : "warn",
        },
        {
          messageDigest: sha256Hex(input.messageId),
          reason: input.reason,
          exchangeCount: input.exchanges.length,
          succeededWriteCount: counts.succeeded.length,
          unconfirmedWriteCount: counts.unconfirmed.length,
          unsettledCount: counts.unsettled.length,
          readCount: counts.reads,
          refusedCount: counts.refused,
          maxToolCalls: input.budget.maxToolCalls,
          maxRuntimeMs: input.budget.maxRuntimeMs,
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

const INTERRUPTED_ANSWER = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.stream.answer-retained",
  category: "process",
  owner: "keiko-server",
  emitter: "chat-tool-turn-ending.recordInterruptedChatAnswer",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["cancelled", "failed"],
    },
    retainedChars: COUNT_FIELD,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.stream.answer-retained.line"],
  releaseImpact: "patch",
});

export function recordInterruptedChatAnswer(
  log: ServerLogSink,
  correlationId: string,
  state: "cancelled" | "failed",
  retainedChars: number,
): void {
  try {
    log.write(
      activityLogEvent(
        INTERRUPTED_ANSWER,
        { level: "info", correlationId },
        { state, retainedChars },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

const RESULT_CONDENSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.tool-turn.result-condensed",
  category: "process",
  owner: "keiko-server",
  emitter: "chat-tool-turn-ending.recordChatToolTurnResultCondensed",
  fields: {
    messageDigest: {
      type: "string",
      dataClass: "digest",
      required: true,
      maxLength: 64,
    },
    rowCount: { type: "integer", dataClass: "count", required: true },
    keptRowCount: { type: "integer", dataClass: "count", required: true },
    completeness: {
      type: "string",
      dataClass: "completeness-state",
      required: true,
    },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-tool-transcript"],
  proofIds: ["chat.tool-turn.result-condensed.line"],
  releaseImpact: "minor",
});

/**
 * Recorded when the model read a Jira draft result condensed, as key ranges and groups of alike
 * rows: how many rows the stored result holds and how many entries the model read (#4292).
 */
export function recordChatToolTurnResultCondensed(
  log: ServerLogSink,
  input: {
    readonly correlationId: string;
    readonly messageId: string;
    readonly rowCount: number;
    readonly keptRowCount: number;
  },
): void {
  try {
    log.write(
      activityLogEvent(
        RESULT_CONDENSED,
        { correlationId: input.correlationId, level: "info" },
        {
          messageDigest: sha256Hex(input.messageId),
          rowCount: input.rowCount,
          keptRowCount: input.keptRowCount,
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

const CONTEXT_FITTED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.tool-turn.context-fitted",
  category: "process",
  owner: "keiko-server",
  emitter: "chat-tool-turn-ending.recordChatToolTurnContextFitted",
  fields: {
    messageDigest: {
      type: "string",
      dataClass: "digest",
      required: true,
      maxLength: 64,
    },
    elidedResultCount: { type: "integer", dataClass: "count", required: true },
    continuationMessageCount: {
      type: "integer",
      dataClass: "count",
      required: true,
    },
    completeness: {
      type: "string",
      dataClass: "completeness-state",
      required: true,
    },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-tool-transcript"],
  proofIds: ["chat.tool-turn.context-fitted.line"],
  releaseImpact: "minor",
});

/** Recorded when more older tool results were compacted to keep the turn in the window. */
export function recordChatToolTurnContextFitted(
  log: ServerLogSink,
  input: {
    readonly correlationId: string;
    readonly messageId: string;
    readonly elidedResultCount: number;
    readonly continuationMessageCount: number;
  },
): void {
  try {
    log.write(
      activityLogEvent(
        CONTEXT_FITTED,
        { correlationId: input.correlationId, level: "info" },
        {
          messageDigest: sha256Hex(input.messageId),
          elidedResultCount: input.elidedResultCount,
          continuationMessageCount: input.continuationMessageCount,
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

const CORRECTED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.tool-turn.corrected",
  category: "process",
  owner: "keiko-server",
  emitter: "chat-tool-turn-ending.recordChatToolTurnCorrected",
  fields: {
    messageDigest: {
      type: "string",
      dataClass: "digest",
      required: true,
      maxLength: 64,
    },
    settledExchangeCount: {
      type: "integer",
      dataClass: "count",
      required: true,
    },
    correctionKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "tool-schema",
        "empty-answer",
        "report-omission",
        "report-coverage",
        "unsupported-issue-key",
        "knowledge-coverage",
        "raw-report-key",
        "announced-create",
        "tool-call-as-text",
        "approval-not-requested",
        "report-download-missing",
      ],
    },
    omittedFindingCount: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
    mismatchedRequirementCount: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
    unsupportedKeyCount: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
    rawReportKeyCount: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
    announcementCount: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
    pendingKnowledgePageCount: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
    completeness: {
      type: "string",
      dataClass: "completeness-state",
      required: true,
    },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-tool-transcript"],
  proofIds: ["chat.tool-turn.corrected.line"],
  releaseImpact: "minor",
});

interface ChatToolTurnCorrectionInput {
  readonly correlationId: string;
  readonly messageId: string;
  readonly settledExchangeCount: number;
  readonly correctionKind:
    | "tool-schema"
    | "empty-answer"
    | "report-omission"
    | "report-coverage"
    | "unsupported-issue-key"
    | "knowledge-coverage"
    | "raw-report-key"
    | "announced-create"
    | "tool-call-as-text"
    | "approval-not-requested"
    | "report-download-missing";
  readonly omittedFindingCount?: number;
  readonly mismatchedRequirementCount?: number;
  readonly unsupportedKeyCount?: number;
  readonly rawReportKeyCount?: number;
  readonly announcementCount?: number;
  readonly pendingKnowledgePageCount?: number;
}

type CorrectionCountField =
  | "omittedFindingCount"
  | "mismatchedRequirementCount"
  | "unsupportedKeyCount"
  | "rawReportKeyCount"
  | "announcementCount"
  | "pendingKnowledgePageCount";

/** The optional body-free counts of one correction line: the ones the caller supplied. */
function correctionCounts(
  input: ChatToolTurnCorrectionInput,
): Readonly<Partial<Record<CorrectionCountField, number>>> {
  const supplied: Readonly<Record<CorrectionCountField, number | undefined>> = {
    omittedFindingCount: input.omittedFindingCount,
    mismatchedRequirementCount: input.mismatchedRequirementCount,
    unsupportedKeyCount: input.unsupportedKeyCount,
    rawReportKeyCount: input.rawReportKeyCount,
    announcementCount: input.announcementCount,
    pendingKnowledgePageCount: input.pendingKnowledgePageCount,
  };
  const counts: Partial<Record<CorrectionCountField, number>> = {};
  for (const [name, value] of Object.entries(supplied) as [
    CorrectionCountField,
    number | undefined,
  ][])
    if (value !== undefined) counts[name] = value;
  return counts;
}

/**
 * Recorded when a turn gets one further round carrying a correction instead of ending: a tool call
 * the gateway rejected again after its own schema correction (`tool-schema`), a round the model
 * completed with nothing at all (`empty-answer`), or an answer that left
 * out findings the turn's report pages list (`report-omission`, with their count; never the keys),
 * an answer that gave requirements other issues than the report's requirement pages state
 * (`report-coverage`, with the requirement count; never the ids or keys), or an answer that named issue keys no tool result showed (`unsupported-issue-key`, with their
 * count; never the keys), or an answer that printed the report's internal result keys (`raw-report-key`, with
 * their count; never the keys), an answer that announced a created issue although the turn held no
 * create call (`announced-create`) or wrote a tool call as text (`tool-call-as-text`), each with
 * the count of such sentences or calls and never their text, or unfinished Knowledge pages (`knowledge-coverage`, with the pending
 * page count). A combined correction emits one line per kind for the same admitted model round.
 */
export function recordChatToolTurnCorrected(
  log: ServerLogSink,
  input: ChatToolTurnCorrectionInput,
): void {
  try {
    log.write(
      activityLogEvent(
        CORRECTED,
        { correlationId: input.correlationId, level: "warn" },
        {
          messageDigest: sha256Hex(input.messageId),
          settledExchangeCount: input.settledExchangeCount,
          correctionKind: input.correctionKind,
          ...correctionCounts(input),
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

const DRAFT_OFFER = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.tool-turn.batch-draft-offer",
  category: "process",
  owner: "keiko-server",
  emitter: "chat-tool-turn-ending.recordChatToolBatchDraftOffer",
  fields: {
    messageDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["dispatched", "skipped"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...BATCH_DRAFT_SKIP_REASONS],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-tool-transcript"],
  proofIds: ["chat.tool-turn.batch-draft-offer.line"],
  releaseImpact: "minor",
});

/**
 * Recorded once per settled draft batch: Keiko dispatched the `jira.draft` approval itself
 * (`dispatched`), or left it to the human and the model (`skipped`, with the closed reason). The
 * line carries no draft id, digest, count or text.
 */
export function recordChatToolBatchDraftOffer(
  log: ServerLogSink,
  input: {
    readonly correlationId: string;
    readonly messageId: string;
    readonly decision: "dispatched" | BatchDraftSkipReason;
  },
): void {
  try {
    log.write(
      activityLogEvent(
        DRAFT_OFFER,
        { correlationId: input.correlationId, level: "info" },
        {
          messageDigest: sha256Hex(input.messageId),
          outcome: input.decision === "dispatched" ? "dispatched" : "skipped",
          ...(input.decision === "dispatched" ? {} : { reason: input.decision }),
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

/**
 * An answer built on settled tool results has a visible source: those results. Calling it
 * untraceable would be false, so only that note goes; a marker that cites nothing valid stays.
 */
export function withToolResultsAsSource<
  Answer extends {
    readonly userMessageId: string;
    readonly uncertainty: readonly GroundedUncertainty[];
  },
>(answer: Answer, turn: { readonly hasUsableObservation: () => boolean } | undefined): Answer {
  // The request owns origin custody; persisted legacy-compatible rows cannot authenticate it.
  if (turn?.hasUsableObservation() !== true) return answer;
  return {
    ...answer,
    uncertainty: answer.uncertainty.filter((marker) => marker.kind !== "uncited-answer"),
  };
}
