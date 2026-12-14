import { explicitStatementKind, isRememberRequest } from "@oscharko-dev/keiko-memory-capture";
import type { CaptureOutcome } from "@oscharko-dev/keiko-memory-capture";
import type {
  ConversationMemoryActionWire,
  ConversationMemoryResultWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";
import {
  CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE,
  CONVERSATION_REMEMBER_MEMORY_UNAVAILABLE_NOTICE,
} from "./conversation-prompt.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  memoryEffectivelyEnabled,
  memoryCaptureDisabledReason,
  memoryEnablement,
  memoryTurnEnabled,
} from "./memory-enablement.js";
import { logWithdrawnRecall } from "./memory-enablement-log.js";
import {
  memoryResultStillHeld,
  memoryWithdrawnFromTurn,
  withMemoryAttemptRefresh,
} from "./memory-attempt-refresh.js";
import { logExplicitMemoryRemember } from "./memory-explicit-statement-log.js";
import { guardedModelPort } from "./gateway-attempt-check.js";
import { publicConversationMemoryResult } from "./memory-public-projection.js";

interface MemoryTurn {
  readonly content: string;
  readonly memory: { readonly enabled?: boolean | undefined } | undefined;
}

export const CONVERSATION_MEMORY_OFF_NOTICE =
  "MemoriaViva is switched off. Keiko did not save the requested memory. Tell the person in one short sentence that it was not saved because memory is off.";

export function emptyMemoryResult(enabled: boolean): ConversationMemoryResultWire {
  return {
    context: { enabled, text: "", memories: [], budget: { tokens: 0, used: 0 } },
    actions: [],
  };
}

export function memoryForPromptAssembly(
  deps: UiHandlerDeps,
  memory: ConversationMemoryResultWire,
  correlationId: string | undefined,
): ConversationMemoryResultWire {
  if (!memory.context.enabled) return memory;
  const reason = memoryCaptureDisabledReason(deps);
  if (reason === undefined) return memory;
  logWithdrawnRecall("assembly", reason, correlationId);
  return emptyMemoryResult(false);
}

export function protectMemoryPromptRequest(
  deps: UiHandlerDeps,
  memory: ConversationMemoryResultWire,
  request: GatewayCallRequest,
): GatewayCallRequest {
  if (memory.context.memories.length === 0 && !memory.context.profile?.entries.length)
    return request;
  // Memory switched off while the answer waited leaves the turn's memory out of the next attempt;
  // the answer goes on without it and says so (#4698 review, owner decision 2026-12-12).
  const memoryOff = (): boolean => {
    const reason = memoryCaptureDisabledReason(deps);
    if (reason === undefined) return false;
    logWithdrawnRecall("provider", reason, request.logContext?.correlationId);
    return true;
  };
  // Every attempt reads which of the turn's memories still hold and sends only those (#4698).
  return withMemoryAttemptRefresh(deps.memoryVault, memory, request, memoryOff);
}

export function withMemoryPromptAdmission(
  deps: UiHandlerDeps,
  memory: ConversationMemoryResultWire | undefined,
): UiHandlerDeps {
  if (memory === undefined) return deps;
  const factory: UiHandlerDeps["modelPortFactory"] = (modelId) => {
    const model = deps.modelPortFactory(modelId);
    return model === undefined
      ? undefined
      : guardedModelPort(model, (request) => protectMemoryPromptRequest(deps, memory, request));
  };
  return { ...deps, modelPortFactory: factory };
}

export function memoryRequestForRecall<T extends { readonly enabled: boolean }>(
  deps: UiHandlerDeps,
  memory: T | undefined,
): T | undefined {
  if (memory?.enabled !== true || memoryEffectivelyEnabled(deps)) return memory;
  return undefined;
}

export function memoryOffRememberNoticeFor(
  deps: UiHandlerDeps,
  request: MemoryTurn,
): string | undefined {
  if (!isRememberRequest(request.content)) return undefined;
  if (!memoryEffectivelyEnabled(deps)) return CONVERSATION_MEMORY_OFF_NOTICE;
  if (request.memory?.enabled !== true) return CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE;
  return deps.memoryVault === undefined
    ? CONVERSATION_REMEMBER_MEMORY_UNAVAILABLE_NOTICE
    : undefined;
}

// Undefined admits the statement. A returned list contains the actions for a refusal.
export function refusedMemoryStatement(
  deps: UiHandlerDeps,
  request: MemoryTurn,
  correlationId: string,
): ConversationMemoryActionWire[] | undefined {
  if (memoryOffRememberNoticeFor(deps, request) !== undefined) {
    logExplicitMemoryRemember("memory-off", correlationId);
    const { decidedBy } = memoryEnablement(deps);
    if (request.memory?.enabled === true && (decidedBy === "operator" || decidedBy === "person")) {
      return [{ kind: "rejected", reason: `memory-off-${decidedBy}`, explicitStatement: true }];
    }
    return [];
  }
  // Explicit erasure does not use a record in an answer or learn from the request.
  if (
    explicitStatementKind(request.content) === "forget" ||
    memoryTurnEnabled(deps, request.memory)
  ) {
    return undefined;
  }
  return [];
}

export function allowMemoryCaptureOutcome(deps: UiHandlerDeps, outcome: CaptureOutcome): boolean {
  return (
    outcome.kind === "forget" ||
    (outcome.kind === "rejected" && outcome.statement === "forget") ||
    memoryEffectivelyEnabled(deps)
  );
}

/** The turn's memory result as its answer may still show and credit it (#4698 review). */
export function memoryAsDelivered(
  deps: UiHandlerDeps,
  memory: ConversationMemoryResultWire,
): ConversationMemoryResultWire {
  // Only what the attempts sent decides: an attempt that went out without memory because Memory
  // was switched off shows the calm "disabled for the last request" note. Switching it off after
  // the last attempt went out with memory changes nothing about what this answer received.
  if (memoryWithdrawnFromTurn(memory))
    return { ...emptyMemoryResult(false), actions: memory.actions };
  // The rendered versions were the send boundaries' own: the answer carries what it shows only.
  return publicConversationMemoryResult(memoryResultStillHeld(deps.memoryVault, memory));
}

/**
 * The memory result an answer shows (#4698 review). A precomputed result is what the turn's
 * attempts already sent: it shows exactly that, whatever the switch says now. Only a fresh recall
 * asks the live switch first.
 */
export async function answerMemoryResult(
  deps: UiHandlerDeps,
  memoryRequest: { readonly enabled: boolean } | undefined,
  precomputed: ConversationMemoryResultWire | undefined,
  recall: () => Promise<ConversationMemoryResultWire>,
): Promise<ConversationMemoryResultWire> {
  if (precomputed !== undefined) return memoryAsDelivered(deps, precomputed);
  if (memoryRequestForRecall(deps, memoryRequest) === undefined) return emptyMemoryResult(false);
  return publicConversationMemoryResult(await recall());
}
