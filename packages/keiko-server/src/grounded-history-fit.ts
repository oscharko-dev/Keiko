import {
  countGatewayPromptTokens,
  type GatewayPromptTokenInput,
} from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import type { ContextProfile } from "@oscharko-dev/keiko-contracts";
import type { GroundedConversationContinuity } from "./grounded-conversation-continuity.js";

import { logGroundedContinuityDegradation } from "./chat-continuity-log.js";
import type { ChatToolTurnPort } from "./chat-tool-turn.js";
import { groundedToolTurnGuidance } from "./grounded-plural-synthesis.js";
import { CHAT_ASK_HUMAN_GUIDANCE } from "./ask-human/model-guidance.js";

export function groundedTurnOverhead(
  turn: ChatToolTurnPort | undefined,
  accounting: ContextProfile["tokenAccounting"],
): number {
  if (turn === undefined) return 0;
  const guidance = {
    role: "system" as const,
    content: groundedToolTurnGuidance(turn) + CHAT_ASK_HUMAN_GUIDANCE,
  };
  return (
    (turn.initialPromptOverhead?.(accounting) ?? 0) +
    countGatewayPromptTokens({ messages: [guidance] }, accounting)
  );
}

const MAX_HISTORY_ATTEMPTS = 3;

export interface GroundedHistoryPlan {
  readonly correlationId?: string | undefined;
  readonly overhead: (accounting: ContextProfile["tokenAccounting"]) => number;
  readonly initial: GroundedConversationContinuity;
  readonly assemble: (budget: number) => GroundedConversationContinuity;
  readonly question: (history: string) => string;
  selected: GroundedConversationContinuity;
}

function completeHistory(history: GroundedConversationContinuity): boolean {
  return history.compaction === undefined && history.answerContext.length > 0;
}

interface HistoryWindow {
  readonly effectiveInputBudget: number;
  readonly tokenAccounting?: ContextProfile["tokenAccounting"];
  readonly maxInputTokens?: number | undefined;
  readonly byteOverage?: ((messages: GatewayPromptTokenInput["messages"]) => number) | undefined;
}

function byteExcess(window: HistoryWindow, input: GatewayPromptTokenInput): number {
  return window.byteOverage?.(input.messages) ?? 0;
}

/** Keep the selected references, their lengths and their numbering fixed. Re-render the complete
 * prompt after expanding history so JSON escaping, redaction and tool framing count at admission. */
export function fitGroundedHistory<T extends GatewayPromptTokenInput>(
  plan: GroundedHistoryPlan | undefined,
  window: HistoryWindow | undefined,
  baseline: T,
  render: (question: string) => T,
): T {
  if (plan === undefined || window === undefined) return baseline;
  if (completeHistory(plan.initial)) return baseline;
  plan.selected = plan.initial;
  const count = (input: GatewayPromptTokenInput): number =>
    countGatewayPromptTokens(input, window.tokenAccounting, {
      contextWindow: window.maxInputTokens,
    });
  const limit = Math.max(0, window.effectiveInputBudget - plan.overhead(window.tokenAccounting));
  const baseTokens = count(baseline);
  const recent = count({ messages: [{ role: "user", content: plan.initial.answerContext }] });
  let budget = limit - baseTokens + recent;
  // A turn serialized as reference JSON can cost more than its chat representation.
  let attempts = 0;
  let over = 0;
  while (attempts < MAX_HISTORY_ATTEMPTS && budget > recent) {
    attempts += 1;
    const history = plan.assemble(budget);
    if (history.answerContext.length === 0) {
      logGroundedContinuityDegradation(limit, plan.correlationId, {
        reason: "empty",
        attempts,
        over,
      });
      return baseline;
    }
    const candidate = render(plan.question(history.answerContext));
    const tokens = count(candidate);
    const extraBytes = byteExcess(window, candidate);
    over = Math.max(tokens - limit, extraBytes);
    if (over <= 0) {
      plan.selected = history;
      return candidate;
    }
    const bytes = Buffer.byteLength(
      candidate.messages.map((message) => message.content).join("\n"),
      "utf8",
    );
    const excessShare = extraBytes > 0 ? Math.ceil((budget * extraBytes) / bytes) : 0;
    budget -= Math.max(1, excessShare, tokens - limit);
  }
  logGroundedContinuityDegradation(limit, plan.correlationId, {
    reason: "budget-exceeded",
    attempts,
    over,
  });
  return baseline;
}
