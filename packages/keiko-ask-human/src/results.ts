// Maps stored settlements to the closed results the model receives (ADR-0188 D2, D4).

import {
  ASK_HUMAN_ASSUMPTIONS_INSTRUCTION,
  ASK_HUMAN_PERMISSION_ASSUMPTIONS_INSTRUCTION,
  ASK_HUMAN_PERMISSION_INSTRUCTION,
  ASK_HUMAN_REFUSAL_MESSAGE,
  type AskHumanAnswer,
  type AskHumanAssumptionsNotice,
  type AskHumanBudgetExhausted,
  type AskHumanDeclined,
  type AskHumanInputIssue,
  type AskHumanKind,
  type AskHumanOptionalPermissionNotice,
  type AskHumanRefused,
  type AskHumanResult,
  type AskHumanRunEnded,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { AskHumanRequestRecord, AskHumanSettlement } from "./ports.js";
import type { AskHumanLogPhase } from "./log.js";

export function refusedResult(issues: readonly AskHumanInputIssue[]): AskHumanRefused {
  return { status: "refused", issues, message: ASK_HUMAN_REFUSAL_MESSAGE };
}

/** An outcome without an answer: go on with assumptions; for permission, also no permission. */
function assumptionsNotice(kind: AskHumanKind): AskHumanAssumptionsNotice {
  return kind === "needs_permission"
    ? { permission: "not_granted", instruction: ASK_HUMAN_PERMISSION_ASSUMPTIONS_INSTRUCTION }
    : { instruction: ASK_HUMAN_ASSUMPTIONS_INSTRUCTION };
}

/** An outcome with no instruction of its own: only a permission request says no permission. */
function permissionNotice(kind: AskHumanKind): AskHumanOptionalPermissionNotice {
  return kind === "needs_permission"
    ? { permission: "not_granted", instruction: ASK_HUMAN_PERMISSION_INSTRUCTION }
    : {};
}

function answeredResult(
  requestId: string,
  kind: AskHumanKind,
  answer: AskHumanAnswer,
  repeat: boolean,
): AskHumanResult {
  const marker = repeat ? { repeat: true as const } : {};
  if (kind === "needs_permission") {
    // Built field by field: even a stored option never reaches a permission answer.
    return {
      status: "answered",
      requestId,
      kind,
      answer: {
        ...(answer.text === undefined ? {} : { text: answer.text }),
        material: answer.material,
      },
      authority: "none",
      permission: "not_granted",
      instruction: ASK_HUMAN_PERMISSION_INSTRUCTION,
      ...marker,
    };
  }
  return { status: "answered", requestId, kind, answer, authority: "none", ...marker };
}

/** The closed result of a settled request; `repeat` marks a repeated question's earlier result. */
export function settledResult(
  record: AskHumanRequestRecord,
  settlement: AskHumanSettlement,
  repeat = false,
): AskHumanResult {
  const marker = repeat ? { repeat: true as const } : {};
  switch (settlement.outcome) {
    case "answered":
      return answeredResult(record.requestId, record.kind, settlement.answer, repeat);
    case "declined":
      return {
        status: "declined",
        requestId: record.requestId,
        reason: settlement.reason,
        ...assumptionsNotice(record.kind),
        ...marker,
      };
    case "dismissed":
      return {
        status: "dismissed",
        requestId: record.requestId,
        ...permissionNotice(record.kind),
        ...marker,
      };
    case "run_ended":
      return runEndedResult(record.kind, record.requestId);
  }
}

/** The run ended: about the run's open request, or a call that came after the end. */
export function runEndedResult(kind: AskHumanKind, requestId?: string): AskHumanRunEnded {
  return {
    status: "run_ended",
    ...(requestId === undefined ? {} : { requestId }),
    ...permissionNotice(kind),
  };
}

export function stoppedAskingResult(kind: AskHumanKind): AskHumanDeclined {
  return {
    status: "declined",
    reason: "stopped_asking",
    ...assumptionsNotice(kind),
  };
}

export function budgetExhaustedResult(limit: number, kind: AskHumanKind): AskHumanBudgetExhausted {
  return { status: "budget_exhausted", limit, ...assumptionsNotice(kind) };
}

export const SETTLEMENT_PHASES: Readonly<Record<AskHumanSettlement["outcome"], AskHumanLogPhase>> =
  {
    answered: "answered",
    declined: "declined",
    dismissed: "dismissed",
    run_ended: "run-ended",
  };
