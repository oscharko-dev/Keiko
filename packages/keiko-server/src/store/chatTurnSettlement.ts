import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { sqliteErrorLike } from "@oscharko-dev/keiko-security";
import {
  ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
  thrownActivityFields,
} from "../activity-line-fields.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { ChatMessage } from "./types.js";

/**
 * A turn ends exactly once, but storage can refuse to record that end: a full disk that broke the
 * answer also refuses its settlement. The stored question then stays `pending`, and until the next
 * start every reader waits for a reply nobody is writing. The refused settlement is therefore kept
 * and repeated before the next read or send in that chat.
 */

type EndedState = "failed" | "cancelled";

type EndingWrite = () => ChatMessage | undefined;

interface TurnEnding {
  readonly chatId: string;
  readonly storedTurnId: string;
  readonly state: EndedState;
  readonly write: EndingWrite;
  /** Retry with the published checkpoint when the whole reply does not fit. */
  readonly fallback?: EndingWrite | undefined;
}

interface RefusedEnding {
  readonly chatId: string;
  readonly storedTurnId: string;
  readonly state: EndedState;
  readonly withText: EndingWrite | undefined;
  readonly fallback: EndingWrite;
  refusals: number;
}

const ENDING_FIELDS = {
  state: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["cancelled", "failed"],
  },
  refusalCount: { type: "integer", dataClass: "count", required: true },
} as const;
const FLAG_FIELD = { type: "boolean", dataClass: "closed-enum", required: true } as const;

const SETTLEMENT_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.turn.settlement-refused",
  category: "process",
  owner: "keiko-server",
  emitter: "store.chatTurnSettlement.logRefused",
  fields: {
    ...ENDING_FIELDS,
    answerWaiting: FLAG_FIELD,
    abandoned: FLAG_FIELD,
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 128 },
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.turn.settlement-refused.line"],
  releaseImpact: "patch",
});

const SETTLEMENT_RECOVERED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.turn.settlement-recovered",
  category: "process",
  owner: "keiko-server",
  emitter: "store.chatTurnSettlement.logRecovered",
  fields: { ...ENDING_FIELDS, answerKept: FLAG_FIELD },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.turn.settlement-recovered.line"],
  releaseImpact: "patch",
});

// Every read of the chat repeats a refused ending. A line per doubling keeps the evidence of a disk
// that stays full without a line per read.
function isReportedRefusal(refusals: number): boolean {
  return Number.isInteger(Math.log2(refusals));
}

function logRefused(
  ending: RefusedEnding,
  correlationId: string | undefined,
  error: unknown,
  abandoned = false,
): void {
  if (!abandoned && !isReportedRefusal(ending.refusals)) return;
  try {
    processServerLogSink().write(
      activityLogEvent(
        SETTLEMENT_REFUSED,
        {
          level: "warn",
          correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
          errorKind: "write-failed",
        },
        {
          state: ending.state,
          refusalCount: ending.refusals,
          answerWaiting: ending.withText !== undefined,
          abandoned,
          ...thrownActivityFields(error),
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

function logRecovered(
  ending: RefusedEnding,
  correlationId: string | undefined,
  answerKept: boolean,
): void {
  try {
    processServerLogSink().write(
      activityLogEvent(
        SETTLEMENT_RECOVERED,
        { level: "info", correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
        {
          state: ending.state,
          refusalCount: ending.refusals,
          answerKept,
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

// The primary result codes with which SQLite says that the file cannot be written right now: busy,
// locked, read-only, input/output error, full and not openable. Every other failure is a verdict
// about the write itself, and repeating it would only fail again.
const STORAGE_REFUSALS: ReadonlySet<number> = new Set([5, 6, 8, 10, 13, 14]);

function isStorageRefusal(error: unknown): boolean {
  const { errcode } = sqliteErrorLike(error);
  return typeof errcode === "number" && STORAGE_REFUSALS.has(errcode & 0xff);
}

export interface ChatTurnSettlements {
  /** Names the request a turn belongs to, so that a later recovery stays in its timeline. */
  readonly began: (storedTurnId: string, correlationId: string | undefined) => void;
  /** Runs the write that ends a turn and keeps it for a repeat when storage refuses it. */
  readonly settle: (ending: TurnEnding) => ChatMessage | undefined;
  /** The turn needs no ending any more: its answer is stored. */
  readonly completed: (storedTurnId: string) => void;
  /** Repeats what storage refused in this chat. A refusal leaves the reader what is stored. */
  readonly recover: (chatId: string) => void;
  /**
   * Like `recover`, but passes a refusal on. A send must not go past an open question: its answer
   * would later be stored behind the newer one.
   */
  readonly recoverBeforeSend: (chatId: string) => void;
  /** Drops what is kept for chats that no longer exist. */
  readonly forgetMissing: (exists: (chatId: string) => boolean) => void;
}

interface Refusal {
  readonly error: unknown;
}

class RefusedEndings implements ChatTurnSettlements {
  private readonly correlations = new Map<string, string>();
  private readonly refused = new Map<string, RefusedEnding>();

  public constructor(private readonly db: DatabaseSync) {}

  public began(storedTurnId: string, correlationId: string | undefined): void {
    if (correlationId !== undefined) this.correlations.set(storedTurnId, correlationId);
  }

  public settle(ending: TurnEnding): ChatMessage | undefined {
    const known = this.refused.get(ending.storedTurnId);
    // The handler follows a refused answer with failChatTurn. Use the same fallback
    // here and on a later read so the terminal trigger cannot erase a saved prefix.
    const write =
      ending.fallback === undefined && known !== undefined ? known.fallback : ending.write;
    let result: ChatMessage | undefined;
    try {
      result = write();
    } catch (error) {
      if (isStorageRefusal(error)) this.keep(ending, error);
      throw error;
    }
    if (known === undefined) this.completed(ending.storedTurnId);
    else this.recovered(known, result);
    return result;
  }

  public completed(storedTurnId: string): void {
    this.refused.delete(storedTurnId);
    this.correlations.delete(storedTurnId);
  }

  public recover(chatId: string): void {
    for (const ending of this.openEndings(chatId)) this.repeat(ending);
  }

  public recoverBeforeSend(chatId: string): void {
    for (const ending of this.openEndings(chatId)) {
      const refusal = this.repeat(ending);
      if (refusal !== undefined) throw refusal.error;
    }
  }

  public forgetMissing(exists: (chatId: string) => boolean): void {
    for (const ending of this.refused.values()) {
      if (!exists(ending.chatId)) this.completed(ending.storedTurnId);
    }
  }

  // A settlement is a write of its own. Inside another operation's transaction it could be rolled
  // back with that operation, so it waits for the next read.
  private openEndings(chatId: string): readonly RefusedEnding[] {
    if (this.refused.size === 0 || this.db.isTransaction) return [];
    return [...this.refused.values()].filter((ending) => ending.chatId === chatId);
  }

  private keep(ending: TurnEnding, error: unknown): void {
    const { chatId, storedTurnId, state, write, fallback } = ending;
    // A plain ending follows a refused one that carries the text; the text stays kept.
    const known = this.refused.get(storedTurnId) ?? {
      chatId,
      storedTurnId,
      state,
      withText: fallback === undefined ? undefined : write,
      fallback: fallback ?? write,
      refusals: 0,
    };
    this.refused.set(storedTurnId, known);
    known.refusals += 1;
    logRefused(known, this.correlations.get(storedTurnId), error);
  }

  // The same two steps as the request that ended the turn: with all the text, then with what fits.
  private repeat(ending: RefusedEnding): Refusal | undefined {
    if (ending.withText !== undefined) {
      if (this.attempt(ending, ending.withText) === undefined) return undefined;
    }
    return this.attempt(ending, ending.fallback);
  }

  private attempt(ending: RefusedEnding, write: () => unknown): Refusal | undefined {
    let stored: unknown;
    try {
      stored = write();
    } catch (error) {
      // Not a matter of space or access: repeating the fallback would only fail again and hold
      // up every later question of the chat. It is given up, and the next start settles the turn.
      const abandoned = write === ending.fallback && !isStorageRefusal(error);
      ending.refusals += 1;
      const correlationId = this.correlations.get(ending.storedTurnId);
      logRefused(ending, correlationId, error, abandoned);
      if (!abandoned) return { error };
      this.completed(ending.storedTurnId);
      return undefined;
    }
    this.recovered(ending, stored);
    return undefined;
  }

  private recovered(ending: RefusedEnding, storedAnswer: unknown): void {
    logRecovered(ending, this.correlations.get(ending.storedTurnId), storedAnswer !== undefined);
    this.completed(ending.storedTurnId);
  }
}

export function createChatTurnSettlements(db: DatabaseSync): ChatTurnSettlements {
  return new RefusedEndings(db);
}
