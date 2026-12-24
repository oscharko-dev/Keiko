"use client";

import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { ChatMessage } from "@/lib/types";
import { jiraToolLabel } from "../jira-tool-presentation";
import type { ChatModelProgressView } from "../hooks/useChatSession";
import { useModelSpeed, type ModelSpeedView } from "./useModelSpeed";

/**
 * The tool call a live Chat turn still waits for: the newest call without a result that waits for
 * no decision of the person. Its card shows only once it answered, so the waiting row names it.
 */
export function runningChatToolExchange(
  messages: readonly (ChatMessage | undefined)[],
): ChatToolExchange | undefined {
  for (const message of messages) {
    const running = message?.toolTranscript?.exchanges.findLast(
      (exchange) =>
        exchange.result === undefined &&
        exchange.approval?.state !== "pending" &&
        exchange.humanInput === undefined,
    );
    if (running !== undefined) return running;
  }
  return undefined;
}

/**
 * The model step a live Chat turn is in: each tool result starts a new one, so the first-text time
 * and the wait notice count from the request or from the tool result before the step, never across
 * a tool call's own wait.
 */
export function chatModelStepKey(
  chatKey: string,
  messages: readonly (ChatMessage | undefined)[],
): string {
  const transcript = messages.find(
    (message) => message?.toolTranscript !== undefined,
  )?.toolTranscript;
  const settled =
    transcript?.exchanges.filter((exchange) => exchange.result !== undefined).length ?? 0;
  return `${chatKey}:step:${String(settled)}`;
}

/**
 * What the speed meter measures for the live turn. A streamed turn reports the model's own progress
 * per step (Codex review 2026-12-12), so the meter follows the model, not the redaction's paragraph
 * buffering or a tool round that publishes its answer only at its end. Step `n` keeps the key the
 * shown-text fallback gives the first step, so the first progress frame never restarts the wait
 * clock; a later step starts its own measurement when the model is asked again.
 */
export function chatModelMeterInput(
  chatKey: string,
  turn: readonly (ChatMessage | undefined)[],
  shownChars: number,
  progress: ChatModelProgressView | undefined,
): { readonly answerKey: string; readonly chars: number } {
  if (progress === undefined)
    return { answerKey: chatModelStepKey(chatKey, turn), chars: shownChars };
  return { answerKey: `${chatKey}:step:${String(progress.step - 1)}`, chars: progress.chars };
}

/**
 * What the Chat's live turn shows: the model's speed for its current step, and while a tool call
 * (an MCP server, a connector) runs, that call's name and how long it has taken. The call is measured
 * on its own trace and the model's next step starts at its result, so a slow MCP server never reads
 * as a slow model.
 */
export function useChatModelProgress(input: {
  readonly live: boolean;
  readonly measuring: boolean;
  readonly chatKey: string;
  readonly messages: readonly ChatMessage[];
  readonly streamingAssistantMessage: ChatMessage | undefined;
  readonly progress?: ChatModelProgressView | undefined;
}): {
  readonly modelSpeed: ModelSpeedView | undefined;
  readonly toolWait: ModelSpeedView | undefined;
  readonly runningTool: string | undefined;
} {
  const t = useOptionalWidgetTranslate();
  const { live, measuring, chatKey, messages, streamingAssistantMessage } = input;
  const turn = [streamingAssistantMessage, messages.at(-1)];
  const exchange = live ? runningChatToolExchange(turn) : undefined;
  const meter = chatModelMeterInput(
    chatKey,
    turn,
    streamingAssistantMessage?.content.length ?? 0,
    input.progress,
  );
  const modelSpeed = useModelSpeed({
    active: measuring,
    providerCount: input.progress !== undefined,
    ...meter,
  });
  const toolWait = useModelSpeed({
    active: exchange !== undefined,
    answerKey: exchange === undefined ? undefined : `${chatKey}:tool:${exchange.call.id}`,
    chars: 0,
  });
  if (exchange === undefined) return { modelSpeed, toolWait: undefined, runningTool: undefined };
  // An MCP server's tool keeps the name its server gives it; Keiko's own tools have a label.
  const mcp = exchange.call.name.startsWith("mcp_");
  return {
    modelSpeed,
    toolWait,
    runningTool: mcp ? exchange.call.name : t(jiraToolLabel(exchange)),
  };
}
