import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  GITHUB_EVERYDAY_WRITE_OPERATIONS,
  type GitHubCreationReceipt,
  isGitHubEverydayWriteOperation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ConnectorMutationOutcome } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { MutationJournalError } from "./errors.js";
import {
  acknowledgedStatus,
  journalConflict,
  sameMutationIdentity,
  validateMutationIntent,
  validateMutationSettlement,
} from "./chatToolMutationState.js";
import type {
  ChatToolMutationIntent,
  ChatToolMutationLinkCounts,
  ChatToolMutationMetrics,
  ChatToolMutationRecord,
  UnconfirmedWriteQuery,
  ChatToolMutationPreparation,
  ManagedEffectRefusal,
  ChatToolMutationLocalRefusal,
  ChatToolMutationSettleEvidence,
  ChatToolMutationStore,
  JiraChatToolMutationIntent,
  JiraDraftIssueReceipt,
  McpChatToolMutationIntent,
} from "./chatToolMutationTypes.js";
export const COLUMNS = `invocation_id AS invocationId, chat_id AS chatId, user_message_id AS userMessageId,
  turn_ref AS turnRef, actor_id AS actorId, pod_id AS podId, binding_generation AS bindingGeneration,
  authentication_generation AS credentialGeneration, authority_digest AS authorityDigest, action_digest AS actionDigest,
  operation, correlation_id AS correlationId, phase, outcome, http_status AS httpStatus, created_at AS createdAt, updated_at AS updatedAt,
  source_kind AS sourceKind, configuration_digest AS configurationDigest, server_name AS serverName,
  tool_name AS toolName, protocol_outcome AS protocolOutcome,
  consumer_kind AS consumerKind, coding_run_id AS codingRunId, native_session_id AS nativeSessionId,
  native_message_id AS nativeMessageId, native_call_id AS nativeCallId, native_arguments_digest AS nativeArgumentsDigest,
  native_mcp_action_digest AS nativeMcpActionDigest, batch_digest AS batchDigest`;
// Single writes of one turn. The items of an approved draft are bounded by their own batch instead.
const MAX_MUTATIONS_PER_TURN = 32;
function consumerColumns(intent: ChatToolMutationIntent): readonly (string | null)[] {
  const consumer = intent.consumer;
  return consumer === undefined
    ? ["chat", null, null, null, null, null, null]
    : [
        consumer.kind,
        consumer.runId,
        consumer.sessionId,
        consumer.messageId,
        consumer.callId,
        consumer.argumentsDigest,
        consumer.mcpActionDigest ?? null,
      ];
}
class GuardDenied extends Error {}

// Every write of a draft runs the same few statements; compiling each one again was a large share
// of what the journal cost per item. Only the compiled statement is kept, never a row. The cache
// belongs to one store: a statement holds its database, so a cache keyed by database never frees it.
type Prepare = (sql: string) => StatementSync;
function statementCache(db: DatabaseSync): Prepare {
  const known = new Map<string, StatementSync>();
  return (sql) => {
    const statement = known.get(sql) ?? db.prepare(sql);
    known.set(sql, statement);
    return statement;
  };
}

function assertGitHubNativeEffect(
  current: ChatToolMutationRecord,
  success: boolean,
  id: number | undefined,
): void {
  if (id === undefined) return;
  if (
    !success ||
    current.sourceKind !== "configured-mcp" ||
    current.serverName !== "keiko-github" ||
    !supportsRetryableEffect(current) ||
    !Number.isSafeInteger(id) ||
    id < 1
  )
    throw journalConflict();
}
const CREATION_RECEIPTS = new Set([
  "github.create-issue",
  "github.create-pull-request",
  "github.comment-issue",
  "github.create-release",
]);
function assertGitHubResourceNumber(
  record: ChatToolMutationRecord,
  id: number | undefined,
  number: number | undefined,
): void {
  if (number === undefined) return;
  if (
    id === undefined ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !CREATION_RECEIPTS.has(record.operation)
  )
    throw journalConflict();
}
interface MutationChange {
  readonly record: ChatToolMutationRecord;
  readonly event: "response" | "settled" | "replayed";
}
export function connectorTransaction<T>(db: DatabaseSync, operation: () => T): T {
  if (db.isTransaction) throw journalConflict();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    rollback(db);
    throw error;
  }
}

function rollback(db: DatabaseSync): void {
  if (db.isTransaction) db.exec("ROLLBACK");
}

function durableWrite<T>(db: DatabaseSync, sql: Prepare, operation: () => T): T {
  const setting = sql("PRAGMA synchronous").get();
  if (typeof setting?.synchronous !== "number" || setting.synchronous < 2) throw journalConflict();
  try {
    return connectorTransaction(db, operation);
  } catch (error) {
    if (error instanceof MutationJournalError || error instanceof GuardDenied) throw error;
    throw new MutationJournalError("INTERNAL", "The mutation journal could not be persisted.", 500);
  }
}
function timestamp(now: () => number, previous = 0): number {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) throw journalConflict();
  return Math.max(value, previous);
}
export function rowRecord(value: unknown): ChatToolMutationRecord | undefined {
  if (value === undefined) return undefined;
  const {
    consumerKind,
    codingRunId,
    nativeSessionId,
    nativeMessageId,
    nativeCallId,
    nativeArgumentsDigest,
    nativeMcpActionDigest,
    batchDigest,
    ...fields
  } = value as Record<string, unknown>;
  const row = {
    ...fields,
    ...(batchDigest === null ? {} : { batchDigest }),
    ...(consumerKind === "coding"
      ? {
          consumer: {
            kind: "coding",
            runId: codingRunId,
            sessionId: nativeSessionId,
            messageId: nativeMessageId,
            callId: nativeCallId,
            argumentsDigest: nativeArgumentsDigest,
            ...(nativeMcpActionDigest === null ? {} : { mcpActionDigest: nativeMcpActionDigest }),
          },
        }
      : {}),
  } as unknown as ChatToolMutationRecord;
  if (row.sourceKind === "configured-mcp") return Object.freeze(row);
  const {
    sourceKind: _source,
    configurationDigest: _configuration,
    serverName: _server,
    toolName: _tool,
    protocolOutcome: _protocol,
    ...legacy
  } = row as unknown as Record<string, unknown>;
  return Object.freeze(legacy as unknown as ChatToolMutationRecord);
}
function observedWithinNativeCall(
  row: ChatToolMutationRecord,
  intent: Pick<ChatToolMutationIntent, "consumer" | "invocationId">,
): boolean {
  const current = intent.consumer;
  const prior = row.consumer;
  if (current === undefined || prior === undefined || row.invocationId === intent.invocationId)
    return false;
  return (
    row.phase === "acknowledged" &&
    prior.runId === current.runId &&
    prior.sessionId === current.sessionId &&
    prior.messageId === current.messageId &&
    prior.callId === current.callId
  );
}
const TURN = "chat_id = ? AND turn_ref = ?";
interface TurnKey {
  readonly chatId: string;
  readonly turnRef: string;
}
function hasInflightBarrier(
  rows: readonly ChatToolMutationRecord[],
  intent: Pick<ChatToolMutationIntent, "consumer" | "invocationId">,
): boolean {
  return rows.some(
    (row) =>
      row.phase === "dispatched" ||
      (row.phase === "acknowledged" && !observedWithinNativeCall(row, intent)),
  );
}
/**
 * What stops further writes in a turn: an effect of unknown outcome, or a write in flight. Only
 * those rows are read, so admitting the next item of a large approved draft does not re-read every
 * record the turn already holds.
 */
function turnBarrier(
  sql: Prepare,
  intent: TurnKey & Pick<ChatToolMutationIntent, "consumer" | "invocationId">,
): "unknown-effect" | "in-flight" | undefined {
  const unknown = sql(
    `SELECT 1 FROM chat_tool_mutations WHERE ${TURN} AND outcome IN ('unknown','succeeded-unconfirmed') LIMIT 1`,
  ).get(intent.chatId, intent.turnRef);
  if (unknown !== undefined) return "unknown-effect";
  const open = sql(
    `SELECT ${COLUMNS} FROM chat_tool_mutations WHERE ${TURN} AND phase IN ('dispatched','acknowledged')`,
  )
    .all(intent.chatId, intent.turnRef)
    .map(rowRecord)
    .filter((row): row is ChatToolMutationRecord => row !== undefined);
  return hasInflightBarrier(open, intent) ? "in-flight" : undefined;
}
/** The operations that create a ticket; a draft is journaled as creates, one per item. */
const CREATING_OPERATIONS: ReadonlySet<string> = new Set([
  "jira.create",
  "jira.create-issues",
  "jira.draft",
]);
const CREATED_BY = "('jira.create','jira.create-issues')";
/**
 * An unconfirmed write of the same kind in this Chat that no confirmed one has answered since. Every
 * way of creating a ticket is one kind. A request that left Keiko and was never settled, as after a
 * crash, is unconfirmed too. A confirmed write answers it when it ran on the connection that sent it
 * or on the one asked from, and carries the same content. Different content is answered by any such
 * confirmed write, which the person approved after being told; a draft still needs a confirmed
 * draft item to answer an unconfirmed one.
 */
const UNCONFIRMED_EARLIER_WRITE = `SELECT 1 FROM chat_tool_mutations AS sent
  WHERE sent.chat_id = :chat
    AND (sent.operation = :operation OR (:creates = 1 AND sent.operation IN ${CREATED_BY}))
    AND sent.turn_ref <> :turn
    AND (sent.outcome IN ('unknown','succeeded-unconfirmed') OR sent.phase IN ('dispatched','acknowledged'))
    AND NOT EXISTS (SELECT 1 FROM chat_tool_mutations AS later
      WHERE later.chat_id = sent.chat_id
        AND (later.operation = sent.operation OR (:creates = 1 AND later.operation IN ${CREATED_BY}))
        AND (later.pod_id IS sent.pod_id OR later.pod_id IS :pod)
        AND later.outcome = 'succeeded' AND later.created_at >= sent.created_at
        AND (later.action_digest = sent.action_digest
          OR (sent.action_digest <> :digest AND sent.batch_digest IS NOT :digest
            AND (:operation <> 'jira.draft' OR sent.batch_digest IS NULL
              OR later.batch_digest IS NOT NULL))))
  LIMIT 1`;
/**
 * Whether a record may have reached the provider. The turn bound limits single writes, so a record
 * that settled as a local refusal before dispatch (an existing draft item, a value refused before
 * sending) does not use it up (#4175, #4178). The settlement rules admit those two outcomes only
 * without a provider response; every other record counts.
 */
const HELD_SINGLE_WRITES = `SELECT COUNT(*) AS held FROM chat_tool_mutations WHERE ${TURN}
  AND batch_digest IS NULL AND NOT (phase = 'settled' AND outcome IN ('not-dispatched','rejected'))`;
function blockedTurn(
  sql: Prepare,
  intent: ChatToolMutationIntent,
): ChatToolMutationPreparation | undefined {
  const barrier = turnBarrier(sql, intent);
  if (barrier !== undefined) return { kind: "blocked", reason: barrier };
  // The items of one approved draft are their own batch: the draft authorizes exactly its own
  // items, and its size is bounded in bytes where it is staged, not by this per-turn count (#4178).
  if (intent.batchDigest !== undefined) return undefined;
  const row = sql(HELD_SINGLE_WRITES).get(intent.chatId, intent.turnRef);
  return Number(row?.held ?? 0) >= MAX_MUTATIONS_PER_TURN
    ? { kind: "blocked", reason: "capacity" }
    : undefined;
}
function retryableAttachment(
  prior: ChatToolMutationRecord,
  intent: ChatToolMutationIntent,
): boolean {
  return (
    prior.operation === "jira.attach" &&
    prior.phase === "settled" &&
    (prior.outcome === "rejected" || prior.outcome === "not-dispatched") &&
    prior.invocationId !== intent.invocationId &&
    sameMutationIdentity(prior, intent)
  );
}

/** Only registered providers able to prove a non-effect can reuse an effect key in another turn. */
const RETRYABLE_MANAGED_EFFECTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "keiko-github",
    new Set([
      GITHUB_SUBMIT_REVIEW,
      GITHUB_REPLY_TO_REVIEW_COMMENT,
      ...GITHUB_EVERYDAY_WRITE_OPERATIONS,
    ]),
  ],
]);

function supportsRetryableEffect(source: ChatToolMutationIntent | ChatToolMutationRecord): boolean {
  return (
    source.sourceKind === "configured-mcp" &&
    source.toolName === source.operation &&
    RETRYABLE_MANAGED_EFFECTS.get(source.serverName)?.has(source.operation) === true
  );
}

function reusableManagedOutcome(prior: ChatToolMutationRecord): boolean {
  if (
    prior.phase === "prepared" ||
    prior.outcome === "rejected" ||
    prior.outcome === "not-dispatched"
  )
    return true;
  // A new human turn may ask for the same change again (for example close after reopen).
  // Only independently verified everyday writes can repeat after a successful effect.
  return isGitHubEverydayWriteOperation(prior.operation) && prior.outcome === "succeeded";
}

// A refused or interrupted second decision leaves the earlier PATCH uncertain.
// Retiring its row changes the invocation id, but preserves the exact action digest.
// A verified assignment of this action is the only result that clears this barrier.
function unresolvedIssueState(sql: Prepare, prior: ChatToolMutationRecord): boolean {
  if (prior.operation !== "github.update-issue") return false;
  if (prior.phase === "settled" && prior.outcome === "unknown") return true;
  if (!reusableManagedOutcome(prior) || prior.outcome === "succeeded") return false;
  return (
    sql(
      `SELECT 1 FROM chat_tool_mutations AS lost
      WHERE lost.action_digest = ? AND lost.operation = 'github.update-issue'
        AND lost.phase = 'settled' AND lost.outcome = 'unknown'
        AND NOT EXISTS (SELECT 1 FROM chat_tool_mutations AS verified
          WHERE verified.action_digest = lost.action_digest AND verified.operation = lost.operation
            AND verified.outcome = 'succeeded' AND verified.rowid > lost.rowid)
      LIMIT 1`,
    ).get(prior.actionDigest) !== undefined
  );
}

// Recheck the exact issue identity inside the transaction that archives the prior
// decision. Two simultaneous cards cannot both replace the same attempt.
function replacesIssueDecision(
  prior: ChatToolMutationRecord,
  next: ChatToolMutationIntent,
): boolean {
  if (next.sourceKind !== "configured-mcp" || !sameIssueContext(prior, next)) return false;
  const decision = next.issueStateDecision;
  if (decision === undefined) return false;
  return (
    decision.effect === prior.invocationId &&
    decision.priorChatId === prior.chatId &&
    decision.priorTurnRef === prior.turnRef
  );
}

function sameIssueContext(prior: ChatToolMutationRecord, next: ChatToolMutationIntent): boolean {
  return (
    prior.sourceKind === "configured-mcp" &&
    next.sourceKind === "configured-mcp" &&
    prior.serverName === "keiko-github" &&
    next.serverName === prior.serverName &&
    prior.operation === "github.update-issue" &&
    prior.actorId === next.actorId &&
    prior.configurationDigest === next.configurationDigest &&
    next.chatId === prior.chatId &&
    next.turnRef !== prior.turnRef
  );
}

function canReprepareEffect(
  sql: Prepare,
  prior: ChatToolMutationRecord,
  next: ChatToolMutationIntent,
): boolean {
  if (
    !supportsRetryableEffect(prior) ||
    prior.operation !== next.operation ||
    prior.actionDigest !== next.actionDigest ||
    next.sourceKind !== "configured-mcp"
  )
    return false;
  if (prior.chatId === next.chatId && prior.turnRef === next.turnRef) return false;
  if (unresolvedIssueState(sql, prior)) return replacesIssueDecision(prior, next);
  return next.issueStateDecision === undefined && reusableManagedOutcome(prior);
}

function effectConflict(
  sql: Prepare,
  prior: ChatToolMutationRecord | undefined,
  intent: McpChatToolMutationIntent,
): ManagedEffectRefusal | undefined {
  if (!supportsRetryableEffect(intent)) return "identity-conflict";
  if (prior === undefined)
    return intent.issueStateDecision === undefined ? undefined : "identity-conflict";
  const sameTurn = prior.chatId === intent.chatId && prior.turnRef === intent.turnRef;
  const compatible = sameTurn
    ? prior.phase === "prepared" &&
      !unresolvedIssueState(sql, prior) &&
      sameMutationIdentity(prior, intent)
    : canReprepareEffect(sql, prior, intent);
  return compatible ? undefined : "identity-conflict";
}

function competingTurnEffect(
  record: ChatToolMutationRecord | undefined,
  intent: McpChatToolMutationIntent,
): ManagedEffectRefusal | undefined {
  if (record === undefined || record.invocationId === intent.invocationId) return undefined;
  if (record.outcome === "rejected") return "turn-effect-rejected";
  if (record.outcome === "not-dispatched") return "turn-effect-not-dispatched";
  return "turn-effect-conflict";
}

function holdsTurnReservation(
  record: ChatToolMutationRecord | undefined,
  intent: ChatToolMutationIntent,
): boolean {
  return (
    record?.phase === "prepared" &&
    record.chatId === intent.chatId &&
    record.turnRef === intent.turnRef
  );
}

function sameTurnPreparation(
  record: ChatToolMutationRecord,
  intent: ChatToolMutationIntent,
  durableEffect: boolean,
): boolean {
  return (
    (!durableEffect || record.invocationId === intent.invocationId) &&
    sameMutationIdentity(record, intent)
  );
}

/** One SQLite commit precedes every possible external effect; nested savepoints are insufficient. */
export type RecordConnectorMutation = (
  record: ChatToolMutationRecord,
  phase: "prepared" | "replayed" | "dispatched" | "response" | "settled",
  links?: ChatToolMutationLinkCounts,
  refusal?: ChatToolMutationLocalRefusal,
  metrics?: ChatToolMutationMetrics,
) => void;

export type CurrentMutationConsumer = (
  intent: ChatToolMutationRecord | ChatToolMutationIntent,
) => boolean;

class MutationStore implements ChatToolMutationStore {
  private readonly sql: Prepare;
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    private readonly recordMutation: RecordConnectorMutation,
    private readonly current: CurrentMutationConsumer,
    private readonly requireEvidence?: RecordConnectorMutation,
  ) {
    this.sql = statementCache(db);
  }
  find(invocationId: string): ChatToolMutationRecord | undefined {
    return rowRecord(
      this.sql(`SELECT ${COLUMNS} FROM chat_tool_mutations WHERE invocation_id = ?`).get(
        invocationId,
      ),
    );
  }
  preparedNative(
    input: Parameters<NonNullable<ChatToolMutationStore["preparedNative"]>>[0],
  ): ChatToolMutationRecord | undefined {
    const rows = this.sql(
      `SELECT ${COLUMNS} FROM chat_tool_mutations WHERE consumer_kind='coding'
      AND coding_run_id=? AND native_session_id=? AND server_name=? AND tool_name=? AND native_arguments_digest=? AND turn_ref=? AND phase='prepared' LIMIT 2`,
    ).all(
      input.runId,
      input.sessionId,
      input.serverName,
      input.toolName,
      input.argumentsDigest,
      input.turnRef,
    );
    return rows.length === 1 ? rowRecord(rows[0]) : undefined;
  }
  unsettledNative(runId: string): readonly ChatToolMutationRecord[] {
    return this.sql(
      `SELECT ${COLUMNS} FROM chat_tool_mutations WHERE consumer_kind='coding' AND coding_run_id=?
      AND (phase IN ('dispatched','acknowledged') OR outcome IN ('unknown','succeeded-unconfirmed')) LIMIT 257`,
    )
      .all(runId)
      .map((row) => rowRecord(row))
      .filter((row): row is ChatToolMutationRecord => row !== undefined);
  }
  private requireRecord(invocationId: string): ChatToolMutationRecord {
    const record = this.find(invocationId);
    if (record === undefined) throw journalConflict();
    return record;
  }
  /**
   * Whether this write may repeat one of an earlier turn that reached the provider without a
   * confirmation. A turn blocks itself; across turns nothing else remembers it (#4905).
   */
  unconfirmedEarlierWrite(write: UnconfirmedWriteQuery): boolean {
    const held = this.db.prepare(UNCONFIRMED_EARLIER_WRITE).get({
      chat: write.chatId,
      operation: write.operation,
      creates: CREATING_OPERATIONS.has(write.operation) ? 1 : 0,
      turn: write.turnRef,
      pod: write.podId,
      digest: write.actionDigest,
    });
    return held !== undefined;
  }
  prepare(intent: ChatToolMutationIntent): ChatToolMutationPreparation {
    return this.prepareIntent(intent, false);
  }
  checkRetryableEffect(intent: McpChatToolMutationIntent): ManagedEffectRefusal | undefined {
    const prior = this.find(intent.invocationId);
    const conflict =
      effectConflict(this.sql, prior, intent) ??
      competingTurnEffect(this.findTurnEffect(intent), intent);
    if (conflict !== undefined) return conflict;
    if (holdsTurnReservation(prior, intent))
      return turnBarrier(this.sql, intent) === undefined ? undefined : "turn-blocked";
    const refusal = blockedTurn(this.sql, intent);
    if (refusal?.kind !== "blocked") return undefined;
    return refusal.reason === "capacity" ? "turn-capacity" : "turn-blocked";
  }
  prepareRetryableEffect(intent: McpChatToolMutationIntent): ChatToolMutationPreparation {
    if (!supportsRetryableEffect(intent)) throw journalConflict();
    return this.prepareIntent(intent, true);
  }
  findJiraDraftRecord(intent: JiraChatToolMutationIntent): ChatToolMutationRecord | undefined {
    if (intent.operation !== "jira.create" || intent.batchDigest === undefined) return undefined;
    // Preparation replays by action within the turn, even when the new call has another ID.
    // Read only that original record, with its own receipt, for the same user message.
    const prior = this.findTurnEffect(intent);
    return prior?.userMessageId === intent.userMessageId && sameMutationIdentity(prior, intent)
      ? prior
      : undefined;
  }
  private findTurnEffect(intent: ChatToolMutationIntent): ChatToolMutationRecord | undefined {
    return rowRecord(
      this.sql(
        `SELECT ${COLUMNS} FROM chat_tool_mutations WHERE ${TURN} AND action_digest = ?`,
      ).get(intent.chatId, intent.turnRef, intent.actionDigest),
    );
  }
  private prepareIntent(
    intent: ChatToolMutationIntent,
    retryAcrossTurns: boolean,
  ): ChatToolMutationPreparation {
    validateMutationIntent(intent);
    const result = durableWrite(this.db, this.sql, (): ChatToolMutationPreparation => {
      const prior = this.findTurnEffect(intent);
      if (prior !== undefined && !retryableAttachment(prior, intent)) {
        if (!sameTurnPreparation(prior, intent, retryAcrossTurns)) throw journalConflict();
        return { kind: "replayed", record: prior };
      }
      // Reading this exact durable outcome grants no new effect, including after turn recovery.
      // Retiring/retrying an attachment and preparing any new write still require a current turn.
      if (!this.current(intent)) throw journalConflict();
      const blocked = blockedTurn(this.sql, intent);
      if (blocked !== undefined) return blocked;
      if (prior !== undefined) this.retire(prior);
      this.reserveInvocation(intent, retryAcrossTurns);
      const createdAt = timestamp(this.now);
      this.insertPrepared(intent, createdAt);
      const record = this.requireRecord(intent.invocationId);
      this.requireEvidence?.(record, "prepared");
      return { kind: "prepared", record };
    });
    if (
      result.kind === "replayed" ||
      (result.kind === "prepared" && this.requireEvidence === undefined)
    )
      this.recordMutation(result.record, result.kind);
    return result;
  }
  private reserveInvocation(intent: ChatToolMutationIntent, retryAcrossTurns: boolean): void {
    const existing = this.find(intent.invocationId);
    if (existing === undefined) return;
    if (!retryAcrossTurns || !canReprepareEffect(this.sql, existing, intent))
      throw journalConflict();
    this.archiveSettledAttempt(existing);
  }
  /** Keep the historical attempt and free the effect id for a fresh human turn. */
  private archiveSettledAttempt(record: ChatToolMutationRecord): void {
    const archivedId = createHash("sha256")
      .update(JSON.stringify([record.invocationId, record.chatId, record.turnRef]))
      .digest("hex");
    this.sql(
      "UPDATE chat_tool_mutations SET invocation_id = ?, phase = 'settled', outcome = ?, updated_at = ? WHERE invocation_id = ?",
    ).run(
      archivedId,
      record.outcome ?? "not-dispatched",
      timestamp(this.now, record.updatedAt),
      record.invocationId,
    );
  }
  /**
   * A refused or never-sent attachment left no remote effect, and the model is told to request it
   * again after correcting the file; the retry is a new call and must not replay that refusal. The
   * old record keeps its identity and outcome under a retired action digest (#4176).
   */
  private retire(record: ChatToolMutationRecord): void {
    this.sql("UPDATE chat_tool_mutations SET action_digest = ? WHERE invocation_id = ?").run(
      createHash("sha256")
        .update(`${record.actionDigest}:retired:${record.invocationId}`)
        .digest("hex"),
      record.invocationId,
    );
  }
  private insertPrepared(intent: ChatToolMutationIntent, createdAt: number): void {
    this.sql(
      `INSERT INTO chat_tool_mutations (invocation_id, chat_id, user_message_id, turn_ref, actor_id, pod_id, binding_generation, authentication_generation, authority_digest, action_digest, operation, correlation_id, phase, created_at, updated_at, source_kind, configuration_digest, server_name, tool_name, consumer_kind, coding_run_id, native_session_id, native_message_id, native_call_id, native_arguments_digest, native_mcp_action_digest, batch_digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      intent.invocationId,
      intent.chatId,
      intent.userMessageId,
      intent.turnRef,
      intent.actorId,
      intent.podId,
      intent.bindingGeneration,
      intent.credentialGeneration,
      intent.authorityDigest,
      intent.actionDigest,
      intent.operation,
      intent.correlationId,
      createdAt,
      createdAt,
      intent.sourceKind ?? "jira",
      intent.sourceKind === "configured-mcp" ? intent.configurationDigest : null,
      intent.sourceKind === "configured-mcp" ? intent.serverName : null,
      intent.sourceKind === "configured-mcp" ? intent.toolName : null,
      ...consumerColumns(intent),
      intent.batchDigest ?? null,
    );
  }
  gitHubNativeEffectId(invocationId: string): number | undefined {
    const row = this.sql(
      "SELECT native_effect_id AS effectId FROM chat_tool_github_receipts WHERE invocation_id = ?",
    ).get(invocationId);
    return typeof row?.effectId === "number" ? row.effectId : undefined;
  }
  gitHubCreationReceipt(invocationId: string): GitHubCreationReceipt | undefined {
    const row = this.sql(
      "SELECT native_effect_id AS id, native_resource_number AS number FROM chat_tool_github_receipts WHERE invocation_id = ?",
    ).get(invocationId);
    return typeof row?.id === "number" && typeof row.number === "number"
      ? { id: row.id, number: row.number }
      : undefined;
  }
  private assertCreationReceipt(invocationId: string, expected: GitHubCreationReceipt): void {
    const current = this.gitHubCreationReceipt(invocationId);
    if (current?.id !== expected.id || current.number !== expected.number) throw journalConflict();
  }
  private assertReplayReceipt(
    invocationId: string,
    id: number | undefined,
    number: number | undefined,
  ): void {
    if (id === undefined) return;
    if (number !== undefined) this.assertCreationReceipt(invocationId, { id, number });
    else if (this.gitHubNativeEffectId(invocationId) !== id) throw journalConflict();
  }
  beginDispatch(invocationId: string, guard: () => boolean): boolean {
    try {
      const record = durableWrite(this.db, this.sql, (): ChatToolMutationRecord | undefined => {
        const current = this.requireRecord(invocationId);
        if (current.phase !== "prepared") return undefined;
        if (!this.current(current)) throw journalConflict();
        if (turnBarrier(this.sql, current) !== undefined) return undefined;
        // A synchronous guard may atomically redeem an approval in this same transaction.
        if (!guardApproved(guard())) throw new GuardDenied();
        this.sql(
          "UPDATE chat_tool_mutations SET phase = 'dispatched', updated_at = ? WHERE invocation_id = ?",
        ).run(timestamp(this.now, current.updatedAt), invocationId);
        const dispatched = this.requireRecord(invocationId);
        this.requireEvidence?.(dispatched, "dispatched");
        return dispatched;
      });
      if (record === undefined) return false;
      if (this.requireEvidence === undefined) this.recordMutation(record, "dispatched");
      return true;
    } catch (error) {
      if (error instanceof GuardDenied) return false;
      throw error;
    }
  }
  acknowledge(invocationId: string, httpStatus: number): ChatToolMutationRecord {
    if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)
      throw journalConflict();
    const change = durableWrite(this.db, this.sql, (): MutationChange => {
      const current = this.requireRecord(invocationId);
      if (current.sourceKind === "configured-mcp") throw journalConflict();
      if (current.httpStatus !== null) {
        if (current.httpStatus !== httpStatus) throw journalConflict();
        return { record: current, event: "replayed" };
      }
      if (current.phase !== "dispatched") throw journalConflict();
      this.sql(
        "UPDATE chat_tool_mutations SET phase = ?, http_status = ?, updated_at = ? WHERE invocation_id = ?",
      ).run(
        acknowledgedStatus(httpStatus) ? "acknowledged" : "dispatched",
        httpStatus,
        timestamp(this.now, current.updatedAt),
        invocationId,
      );
      return { record: this.requireRecord(invocationId), event: "response" };
    });
    this.recordMutation(change.record, change.event);
    return change.record;
  }
  acknowledgeMcp(
    invocationId: string,
    success: boolean,
    gitHubNativeEffectId?: number,
    nativeResourceNumber?: number,
  ): ChatToolMutationRecord {
    const protocolOutcome = success ? "success" : "error";
    const change = durableWrite(this.db, this.sql, (): MutationChange => {
      const current = this.requireRecord(invocationId);
      if (current.sourceKind !== "configured-mcp") throw journalConflict();
      assertGitHubNativeEffect(current, success, gitHubNativeEffectId);
      assertGitHubResourceNumber(current, gitHubNativeEffectId, nativeResourceNumber);
      if (current.protocolOutcome !== null) {
        if (current.protocolOutcome !== protocolOutcome) throw journalConflict();
        this.assertReplayReceipt(invocationId, gitHubNativeEffectId, nativeResourceNumber);
        return { record: current, event: "replayed" };
      }
      if (current.phase !== "dispatched") throw journalConflict();
      if (gitHubNativeEffectId !== undefined) {
        this.sql(
          "INSERT INTO chat_tool_github_receipts (invocation_id, native_effect_id, native_resource_number) VALUES (?, ?, ?)",
        ).run(invocationId, gitHubNativeEffectId, nativeResourceNumber ?? null);
      }
      this.sql(
        "UPDATE chat_tool_mutations SET phase = ?, protocol_outcome = ?, updated_at = ? WHERE invocation_id = ?",
      ).run(
        success ? "acknowledged" : "dispatched",
        protocolOutcome,
        timestamp(this.now, current.updatedAt),
        invocationId,
      );
      return { record: this.requireRecord(invocationId), event: "response" };
    });
    this.recordMutation(change.record, change.event);
    return change.record;
  }
  /** Requires definitive non-effect evidence from the managed transport. */
  settleManagedNonEffect(
    invocationId: string,
    evidence: Parameters<ChatToolMutationStore["settleManagedNonEffect"]>[1],
  ): void {
    if (evidence.kind === "rejected" && !definitiveNativeRefusalStatus(evidence.status))
      throw journalConflict();
    const record = durableWrite(this.db, this.sql, (): ChatToolMutationRecord => {
      const current = this.requireRecord(invocationId);
      if (
        current.sourceKind !== "configured-mcp" ||
        !supportsRetryableEffect(current) ||
        current.phase !== "dispatched" ||
        current.protocolOutcome !== null
      )
        throw journalConflict();
      this.sql(
        "UPDATE chat_tool_mutations SET phase = 'settled', outcome = ?, updated_at = ? WHERE invocation_id = ?",
      ).run(evidence.kind, timestamp(this.now, current.updatedAt), invocationId);
      return this.requireRecord(invocationId);
    });
    this.recordMutation(record, "settled");
  }
  /** Reconcile an attempted managed write after the provider proves its exact effect. */
  acknowledgeManagedReadback(invocationId: string, receipt?: GitHubCreationReceipt): void {
    const change = durableWrite(this.db, this.sql, (): MutationChange => {
      const prior = this.requireRecord(invocationId);
      if (!supportsRetryableEffect(prior) || prior.phase === "prepared") throw journalConflict();
      if (receipt) this.assertCreationReceipt(invocationId, receipt);
      if (prior.outcome === "succeeded") return { record: prior, event: "replayed" };
      if (
        prior.phase === "settled" &&
        prior.outcome !== "unknown" &&
        prior.outcome !== "succeeded-unconfirmed"
      )
        throw journalConflict();
      this.sql(
        "UPDATE chat_tool_mutations SET phase = 'settled', outcome = 'succeeded', protocol_outcome = 'success', updated_at = ? WHERE invocation_id = ?",
      ).run(timestamp(this.now, prior.updatedAt), invocationId);
      return { record: this.requireRecord(invocationId), event: "settled" };
    });
    this.recordMutation(change.record, change.event);
  }
  private bindJiraDraftIssue(
    current: ChatToolMutationRecord,
    outcome: ConnectorMutationOutcome,
    issue: JiraDraftIssueReceipt,
  ): void {
    if (
      current.sourceKind === "configured-mcp" ||
      current.operation !== "jira.create" ||
      current.batchDigest === undefined ||
      (outcome !== "succeeded" && outcome !== "not-dispatched")
    )
      throw journalConflict();
    this.sql(
      "INSERT INTO chat_tool_jira_draft_receipts(invocation_id, issue_key, issue_id) VALUES (?, ?, ?)",
    ).run(current.invocationId, issue.issueKey, issue.issueId);
  }
  settle(
    invocationId: string,
    outcome: ConnectorMutationOutcome,
    links?: ChatToolMutationLinkCounts,
    evidence?: ChatToolMutationSettleEvidence,
    refusal?: ChatToolMutationLocalRefusal,
    metrics?: ChatToolMutationMetrics,
  ): ChatToolMutationRecord {
    const change = durableWrite(this.db, this.sql, (): MutationChange => {
      const current = this.requireRecord(invocationId);
      validateMutationSettlement(current, outcome, evidence?.jiraErrorDocument === true);
      if (current.phase === "settled") return { record: current, event: "replayed" };
      if (evidence?.jiraDraftIssue !== undefined)
        this.bindJiraDraftIssue(current, outcome, evidence.jiraDraftIssue);
      this.sql(
        "UPDATE chat_tool_mutations SET phase = 'settled', outcome = ?, updated_at = ? WHERE invocation_id = ?",
      ).run(outcome, timestamp(this.now, current.updatedAt), invocationId);
      return { record: this.requireRecord(invocationId), event: "settled" };
    });
    const settled = change.event === "settled";
    this.recordMutation(
      change.record,
      change.event,
      settled ? links : undefined,
      settled ? refusal : undefined,
      settled ? metrics : undefined,
    );
    return change.record;
  }
}

function definitiveNativeRefusalStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408;
}

function guardApproved(result: unknown): boolean {
  return result === true;
}
/** Both host compositions use this durable store with their own current-consumer admission. */
export function createConnectorMutationStore(
  db: DatabaseSync,
  now: () => number,
  record: RecordConnectorMutation,
  current: CurrentMutationConsumer,
  requireEvidence?: RecordConnectorMutation,
): MutationStore {
  return new MutationStore(db, now, record, current, requireEvidence);
}
