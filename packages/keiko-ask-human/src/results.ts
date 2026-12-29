// Maps stored settlements to the closed results the model receives (ADR-0188 D2, D4).

import {
  ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
  ASK_HUMAN_REFUSAL_MESSAGE,
  type AskHumanBudgetExhausted,
  type AskHumanDeclined,
  type AskHumanInputIssue,
  type AskHumanRefused,
  type AskHumanResult,
  type AskHumanRunEnded,
  type AskHumanUnknownRequest,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { AskHumanRequestRecord, AskHumanSettlement } from "./ports.js";
import type { AskHumanLogPhase } from "./log.js";

const noInformation = { instruction: ASK_HUMAN_NO_INFORMATION_INSTRUCTION } as const;

export function refusedResult(issues: readonly AskHumanInputIssue[]): AskHumanRefused {
  return { status: "refused", issues, message: ASK_HUMAN_REFUSAL_MESSAGE, ...noInformation };
}

/** The closed result of a settled request. A repeat carries the earlier result. */
export function settledResult(
  record: AskHumanRequestRecord,
  settlement: AskHumanSettlement,
  repeat = false,
): AskHumanResult {
  const { requestId, kind } = record;
  const marker = repeat ? { repeat: true as const } : {};
  switch (settlement.outcome) {
    case "answered":
      return {
        status: "answered",
        requestId,
        kind,
        answer: settlement.answer,
        authority: "none",
        ...marker,
      };
    case "declined":
      return {
        status: "declined",
        requestId,
        reason: settlement.reason,
        ...noInformation,
        ...marker,
      };
    case "dismissed":
      return { status: "dismissed", requestId, ...noInformation, ...marker };
    case "run_ended":
      return runEndedResult(requestId);
  }
}

export function runEndedResult(requestId?: string): AskHumanRunEnded {
  return {
    status: "run_ended",
    ...(requestId === undefined ? {} : { requestId }),
    ...noInformation,
  };
}

export function stoppedAskingResult(): AskHumanDeclined {
  return { status: "declined", reason: "stopped_asking", ...noInformation };
}

export function budgetExhaustedResult(limit: number): AskHumanBudgetExhausted {
  return { status: "budget_exhausted", limit, ...noInformation };
}

export function unknownRequestResult(requestId: string): AskHumanUnknownRequest {
  return { status: "unknown_request", requestId, ...noInformation };
}

export const SETTLEMENT_PHASES: Readonly<Record<AskHumanSettlement["outcome"], AskHumanLogPhase>> =
  {
    answered: "answered",
    declined: "declined",
    dismissed: "dismissed",
    run_ended: "run-ended",
  };
