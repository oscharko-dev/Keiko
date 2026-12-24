import type { DatabaseSync } from "node:sqlite";
import {
  COLUMNS,
  createConnectorMutationStore,
  rowRecord,
  MutationJournalError,
  type ChatToolMutationIntent,
  type ChatToolMutationRecord,
  type ChatToolMutationStore,
  type JiraDraftIssueReceipt,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import type { ServerLogSink } from "../observability/index.js";
import { processServerLogSink } from "../process-log-sink.js";
import { CHAT_TOOL_TURN_BUDGET } from "../chat-tool-turn-budget.js";
import { journalConflict, uiJournalError } from "./chatToolMutationState.js";
import { recordChatToolMutation } from "./chatToolMutationActivity.js";

/** Read the already admitted canonical turn; this never prepares or dispatches an action. */
export function readChatToolMutationTurn(
  db: DatabaseSync,
  chatId: string,
  turnRef: string,
): readonly ChatToolMutationRecord[] {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM chat_tool_mutations WHERE chat_id = ? AND turn_ref = ? AND consumer_kind = 'chat' AND batch_digest IS NULL LIMIT 33`,
    )
    .all(chatId, turnRef)
    .map((row) => rowRecord(row))
    .filter((row): row is ChatToolMutationRecord => row !== undefined);
}

/** Existing native Coding journal rows, for the already owned History message only. */
export function readCodingJiraMutationMessage(
  db: DatabaseSync,
  chatId: string,
  userMessageId: string,
  invocationIds: readonly string[],
): readonly ChatToolMutationRecord[] {
  if (invocationIds.length === 0) return [];
  if (invocationIds.length > CHAT_TOOL_TURN_BUDGET.maxToolCalls) throw journalConflict();
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM chat_tool_mutations
     WHERE chat_id = ? AND user_message_id = ? AND consumer_kind = 'coding'
       AND source_kind = 'configured-mcp' AND server_name = 'jira'
       AND invocation_id IN (${invocationIds.map(() => "?").join(",")})`,
    )
    .all(chatId, userMessageId, ...invocationIds)
    .map((row) => rowRecord(row))
    .filter((row): row is ChatToolMutationRecord => row !== undefined);
}

function isCurrentTurn(
  db: DatabaseSync,
  intent: ChatToolMutationRecord | ChatToolMutationIntent,
): boolean {
  if (intent.consumer !== undefined) {
    const row = db
      .prepare(
        `SELECT 1 FROM coding_history_runs r
      JOIN coding_history_tasks t ON t.chat_id=r.chat_id
      JOIN coding_runtime_snapshots s ON s.run_id=r.run_id
      JOIN chat_messages m ON m.id=r.active_user_message_id AND m.chat_id=r.chat_id
      JOIN coding_history_message_bindings b ON b.run_id=r.run_id AND b.message_id=m.id AND b.source_id=r.active_native_turn_ref
      WHERE r.run_id=? AND r.chat_id=? AND r.active_user_message_id=? AND r.active_native_turn_ref=?
        AND m.role='user' AND t.operator_digest=? AND s.operator_digest=? AND s.authority_digest=?
        AND s.state IN ('running','awaiting-approval') AND s.terminal_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM coding_history_runs next WHERE next.chat_id=r.chat_id AND next.sequence>r.sequence)`,
      )
      .get(
        intent.consumer.runId,
        intent.chatId,
        intent.userMessageId,
        intent.turnRef,
        intent.actorId,
        intent.actorId,
        intent.authorityDigest,
      );
    return row !== undefined;
  }
  const row = db
    .prepare(
      "SELECT 1 FROM chat_messages WHERE id = ? AND chat_id = ? AND role = 'user' AND client_turn_id = ? AND client_turn_state = 'pending'",
    )
    .get(intent.userMessageId, intent.chatId, intent.turnRef);
  return row !== undefined;
}
function mapError<Args extends unknown[], Result>(
  run: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    try {
      return run(...args);
    } catch (error) {
      if (error instanceof MutationJournalError) throw uiJournalError(error);
      throw error;
    }
  };
}

export function createChatToolMutationStore(
  db: DatabaseSync,
  now: () => number,
  log: ServerLogSink = processServerLogSink(),
): ChatToolMutationStore {
  const store = createConnectorMutationStore(
    db,
    now,
    (...event) => {
      recordChatToolMutation(log, ...event);
    },
    (intent) => isCurrentTurn(db, intent),
  );
  return {
    find: mapError(store.find.bind(store)),
    prepare: mapError(store.prepare.bind(store)),
    checkRetryableEffect: mapError(store.checkRetryableEffect.bind(store)),
    prepareRetryableEffect: mapError(store.prepareRetryableEffect.bind(store)),
    settleManagedNonEffect: mapError(store.settleManagedNonEffect.bind(store)),
    acknowledgeManagedReadback: mapError(store.acknowledgeManagedReadback.bind(store)),
    gitHubCreationReceipt: mapError(store.gitHubCreationReceipt.bind(store)),
    unconfirmedEarlierWrite: mapError(store.unconfirmedEarlierWrite.bind(store)),
    findJiraDraftRecord: mapError(store.findJiraDraftRecord.bind(store)),
    jiraDraftIssueReceipt: (invocationId): JiraDraftIssueReceipt | undefined => {
      const row = db
        .prepare(
          "SELECT issue_key AS issueKey, issue_id AS issueId FROM chat_tool_jira_draft_receipts WHERE invocation_id = ?",
        )
        .get(invocationId);
      return typeof row?.issueKey === "string" && typeof row.issueId === "string"
        ? { issueKey: row.issueKey, issueId: row.issueId }
        : undefined;
    },
    gitHubNativeEffectId: mapError(store.gitHubNativeEffectId.bind(store)),
    beginDispatch: mapError(store.beginDispatch.bind(store)),
    acknowledge: mapError(store.acknowledge.bind(store)),
    acknowledgeMcp: mapError(store.acknowledgeMcp.bind(store)),
    settle: mapError(store.settle.bind(store)),
    preparedNative: mapError(store.preparedNative.bind(store)),
    unsettledNative: mapError(store.unsettledNative.bind(store)),
  };
}
