import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
  thrownActivityFields,
} from "../activity-line-fields.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import { UiStoreError } from "./errors.js";

/**
 * A turn ends exactly once, but storage can refuse to record that end: a full disk that broke the
 * answer also refuses its settlement. The stored question then stays `pending`, and until the next
 * start every reader waits for a reply nobody is writing. The refused settlement is therefore kept
 * and repeated before the next read or send in that chat.
 */

type EndedState = "failed" | "cancelled";

interface TurnEnding {
  readonly chatId: string;
  readonly storedTurnId: string;
  readonly state: EndedState;
  /** Whether the ending also stores the text the person already saw. */
  readonly keepsAnswer: boolean;
}

interface RefusedEnding extends TurnEnding {
  readonly write: () => void;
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
  answerKept: { type: "boolean", dataClass: "closed-enum", required: true },
} as const;

const SETTLEMENT_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.turn.settlement-refused",
  category: "process",
  owner: "keiko-server",
  emitter: "store.chatTurnSettlement.logRefused",
  fields: {
    ...ENDING_FIELDS,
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
  fields: ENDING_FIELDS,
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
): void {
  if (!isReportedRefusal(ending.refusals)) return;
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
          answerKept: ending.keepsAnswer,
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

function logRecovered(ending: RefusedEnding, correlationId: string | undefined): void {
  try {
    processServerLogSink().write(
      activityLogEvent(
        SETTLEMENT_RECOVERED,
        { level: "info", correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
        {
          state: ending.state,
          refusalCount: ending.refusals,
          answerKept: ending.keepsAnswer,
        },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
  }
}

export interface ChatTurnSettlements {
  /** Names the request a turn belongs to, so that a later recovery stays in its timeline. */
  readonly began: (storedTurnId: string, correlationId: string | undefined) => void;
  /** Runs the write that ends a turn and keeps it for a repeat when storage refuses it. */
  readonly settle: <T>(ending: TurnEnding, write: () => T) => T;
  /** The turn needs no ending any more: its answer is stored. */
  readonly completed: (storedTurnId: string) => void;
  /** Repeats what storage refused in this chat. A refusal leaves the reader what is stored. */
  readonly recover: (chatId: string) => void;
  /** Like `recover`, but reports a refusal that still leaves this very turn open. */
  readonly recoverTurn: (chatId: string, storedTurnId: string) => void;
  readonly forgetChat: (chatId: string) => void;
}

export function createChatTurnSettlements(db: DatabaseSync): ChatTurnSettlements {
  const correlations = new Map<string, string>();
  const refused = new Map<string, RefusedEnding>();

  const ended = (storedTurnId: string): void => {
    refused.delete(storedTurnId);
    correlations.delete(storedTurnId);
  };

  const repeat = (ending: RefusedEnding): { readonly error: unknown } | undefined => {
    try {
      ending.write();
    } catch (error) {
      ending.refusals += 1;
      logRefused(ending, correlations.get(ending.storedTurnId), error);
      return { error };
    }
    logRecovered(ending, correlations.get(ending.storedTurnId));
    ended(ending.storedTurnId);
    return undefined;
  };

  // A settlement is a write of its own. Inside another operation's transaction it could be rolled
  // back with that operation, so it waits for the next read.
  const openEndings = (chatId: string): readonly RefusedEnding[] =>
    refused.size === 0 || db.isTransaction
      ? []
      : [...refused.values()].filter((ending) => ending.chatId === chatId);

  return {
    began: (storedTurnId, correlationId): void => {
      if (correlationId !== undefined) correlations.set(storedTurnId, correlationId);
    },
    settle: (ending, write) => {
      try {
        const result = write();
        ended(ending.storedTurnId);
        return result;
      } catch (error) {
        // A store error is a verdict about the request, never a refusal of storage. The first
        // refused ending wins, because only it can carry the text the person already saw.
        if (!(error instanceof UiStoreError) && !refused.has(ending.storedTurnId)) {
          const first: RefusedEnding = { ...ending, write, refusals: 1 };
          refused.set(ending.storedTurnId, first);
          logRefused(first, correlations.get(ending.storedTurnId), error);
        }
        throw error;
      }
    },
    completed: (storedTurnId): void => {
      ended(storedTurnId);
    },
    recover: (chatId): void => {
      for (const ending of openEndings(chatId)) repeat(ending);
    },
    recoverTurn: (chatId, storedTurnId): void => {
      for (const ending of openEndings(chatId)) {
        const refusal = repeat(ending);
        if (refusal !== undefined && ending.storedTurnId === storedTurnId) throw refusal.error;
      }
    },
    forgetChat: (chatId): void => {
      for (const ending of [...refused.values()]) {
        if (ending.chatId === chatId) ended(ending.storedTurnId);
      }
    },
  };
}
