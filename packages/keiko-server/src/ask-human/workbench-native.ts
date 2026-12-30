import {
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_NAME,
  ASK_HUMAN_WORKBENCH_SERVER_NAME,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { NormalizedToolCall } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { mcpToolAction } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { canonicalise } from "@oscharko-dev/keiko-security/hashing";
import type { OpenCodeV2HttpClient } from "../coding-runtime/opencodeV2HttpClient.js";
import { openCodeToolContentText } from "../coding-runtime/codingSafeActivityToolDetail.js";
import type { WorkbenchAskHumanCheckpoint } from "./workbench-state.js";

export const WORKBENCH_ASK_HUMAN_ACTION = mcpToolAction(
  ASK_HUMAN_WORKBENCH_SERVER_NAME,
  ASK_HUMAN_TOOL_NAME,
);
const STATUS_ACTION = mcpToolAction(ASK_HUMAN_WORKBENCH_SERVER_NAME, ASK_HUMAN_STATUS_TOOL_NAME);

export type NativeHistory = readonly Readonly<Record<string, unknown>>[];

export interface WorkbenchAskHumanNativeRun {
  readonly sessionId: string;
  readonly client: Pick<OpenCodeV2HttpClient, "recentMessages" | "active">;
  readonly current: () => boolean;
}

export interface WorkbenchGatewayMessage {
  readonly role: string;
  readonly content: string;
  readonly toolCallId?: string | undefined;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string }[] | undefined;
}

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function onlyTool(message: NativeHistory[number] | undefined): NativeHistory[number] | undefined {
  if (!Array.isArray(message?.content)) return undefined;
  const content: readonly unknown[] = message.content;
  const tools = content.map(object).filter((part) => part?.type === "tool");
  return tools.length === 1 ? tools[0] : undefined;
}

export function lastMatchingMessage<T>(
  history: readonly T[],
  matches: (entry: T) => boolean,
): T | undefined {
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index];
    if (entry !== undefined && matches(entry)) return entry;
  }
  return undefined;
}

function latestAssistant(history: NativeHistory): NativeHistory[number] | undefined {
  return lastMatchingMessage(history, (entry) => entry.type === "assistant");
}

export function runningNativeAsk(
  history: NativeHistory,
  input: unknown,
): { readonly messageId: string; readonly callId: string } | undefined {
  const message = latestAssistant(history);
  const part = onlyTool(message);
  const state = object(part?.state);
  if (
    typeof message?.id !== "string" ||
    part?.name !== WORKBENCH_ASK_HUMAN_ACTION ||
    typeof part.id !== "string" ||
    state?.status !== "running" ||
    canonicalise(state.input) !== canonicalise(input)
  )
    return undefined;
  return { messageId: message.id, callId: part.id };
}

function toolState(
  message: NativeHistory[number] | undefined,
  call: Pick<NormalizedToolCall, "id" | "name">,
): NativeHistory[number] | undefined {
  const part = onlyTool(message);
  return part?.id === call.id && part.name === call.name ? object(part.state) : undefined;
}

/** OpenCode surrounds MCP text with its own display framing. The relay's closed JSON result
 * starts at its first wire key, and JSON escapes any quotation marks inside supplied text. */
function receiptPayload(output: string, key: "status" | "resumed"): string | undefined {
  const marker = `{"${key}":`;
  const start = output.indexOf(marker);
  if (start < 0 || output.includes(marker, start + marker.length)) return undefined;
  const last = output.lastIndexOf("}");
  return last < start ? undefined : output.slice(start, last + 1);
}

function receiptOutput(
  state: NativeHistory[number] | undefined,
  key: "status" | "resumed",
): string | undefined {
  const text = state?.status === "completed" ? openCodeToolContentText(state) : undefined;
  return text === undefined ? undefined : receiptPayload(text, key);
}

function receiptRecord(output: string): NativeHistory[number] | undefined {
  try {
    return object(JSON.parse(output));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function pendingNativeReceipt(
  history: NativeHistory,
  checkpoint: WorkbenchAskHumanCheckpoint,
): string | undefined {
  const message = history.find(
    (entry) => entry.type === "assistant" && entry.id === checkpoint.messageId,
  );
  const output = receiptOutput(
    toolState(message, {
      id: checkpoint.callId,
      name: WORKBENCH_ASK_HUMAN_ACTION,
    }),
    "status",
  );
  const record = output === undefined ? undefined : receiptRecord(output);
  return record?.status === "pending" && record.requestId === checkpoint.requestId
    ? output
    : undefined;
}

const WAKE_PREFIX = "Continue after Ask Human request ";
const WAKE_SUFFIX = ". The information or refusal is supplied as a tool result.";

export function workbenchWakePrompt({
  requestId,
}: Pick<WorkbenchAskHumanCheckpoint, "requestId">): string {
  return `${WAKE_PREFIX}${requestId}${WAKE_SUFFIX}`;
}

export function workbenchStatusCall(checkpoint: WorkbenchAskHumanCheckpoint): NormalizedToolCall {
  return {
    id: `call_${checkpoint.wakeMessageId}`,
    name: STATUS_ACTION,
    arguments: { requestId: checkpoint.requestId },
  };
}

export function wakePresent(
  history: NativeHistory,
  checkpoint: WorkbenchAskHumanCheckpoint,
): boolean {
  const user = lastMatchingMessage(history, (message) => message.type === "user");
  return user?.id === checkpoint.wakeMessageId && user.text === workbenchWakePrompt(checkpoint);
}

/** OpenCode can project a child report as a user message. Only the bound session's
 * own synthetic history may account for extra user entries after the exact wake. */
export function gatewayMatchesWake(
  messages: readonly WorkbenchGatewayMessage[],
  history: NativeHistory,
  checkpoint: WorkbenchAskHumanCheckpoint,
): boolean {
  if (!wakePresent(history, checkpoint)) return false;
  const users = messages.filter((message) => message.role === "user");
  const wake = workbenchWakePrompt(checkpoint);
  const index = users.findLastIndex(({ content }) => content === wake);
  if (index < 0) return false;
  const nativeWake = history.findLastIndex((message) => message.type === "user");
  return users.slice(index + 1).every(({ content }, offset) => {
    const report = history[nativeWake + offset + 1];
    const metadata = object(report?.metadata);
    return (
      report?.type === "synthetic" &&
      metadata?.source === "subagent" &&
      typeof metadata.childID === "string" &&
      report.text === content
    );
  });
}

export function runningNativeStatus(
  history: NativeHistory,
  checkpoint: WorkbenchAskHumanCheckpoint,
): boolean {
  if (!wakePresent(history, checkpoint)) return false;
  const state = toolState(latestAssistant(history), workbenchStatusCall(checkpoint));
  const input = object(state?.input);
  return state?.status === "running" && input?.requestId === checkpoint.requestId;
}

export function completedNativeStatus(
  history: NativeHistory,
  checkpoint: WorkbenchAskHumanCheckpoint,
): string | undefined {
  const state = toolState(latestAssistant(history), workbenchStatusCall(checkpoint));
  const output = receiptOutput(state, "resumed");
  const record = output === undefined ? undefined : receiptRecord(output);
  const result = object(record?.result);
  if (typeof record?.resumed !== "boolean" || result?.requestId !== checkpoint.requestId)
    return undefined;
  return result.status === "answered" ||
    result.status === "declined" ||
    result.status === "dismissed"
    ? output
    : undefined;
}

type GatewayWake = { readonly requestId: string } | { readonly wakeMessageId: string };

function bareWake(content: string | undefined): GatewayWake | undefined {
  if (content === undefined || !content.startsWith(WAKE_PREFIX) || !content.endsWith(WAKE_SUFFIX))
    return undefined;
  return { requestId: content.slice(WAKE_PREFIX.length, -WAKE_SUFFIX.length) };
}

export function gatewayWake(messages: readonly WorkbenchGatewayMessage[]): GatewayWake | undefined {
  let user: WorkbenchGatewayMessage | undefined;
  let assistant: WorkbenchGatewayMessage | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      user = message;
      assistant = undefined;
    } else if (message.role === "assistant") assistant = message;
  }
  if (assistant === undefined) return bareWake(user?.content);
  const [call] = assistant.toolCalls ?? [];
  if (call?.name !== STATUS_ACTION || !call.id.startsWith("call_")) return undefined;
  return { wakeMessageId: call.id.slice("call_".length) };
}

export function gatewayMatchesReceipt(
  messages: readonly WorkbenchGatewayMessage[],
  call: Pick<NormalizedToolCall, "id" | "name">,
  output: string,
): boolean {
  const assistant = lastMatchingMessage(messages, ({ role }) => role === "assistant");
  if (!hasOnlyCall(assistant, call)) return false;
  const results = messages.filter((entry) => entry.role === "tool" && entry.toolCallId === call.id);
  const [result] = results;
  if (
    results.length !== 1 ||
    result === undefined ||
    messages.lastIndexOf(result) <= messages.lastIndexOf(assistant)
  )
    return false;
  const key = call.name === WORKBENCH_ASK_HUMAN_ACTION ? "status" : "resumed";
  return receiptPayload(result.content, key) === output;
}

function hasOnlyCall(
  assistant: WorkbenchGatewayMessage | undefined,
  call: Pick<NormalizedToolCall, "id" | "name">,
): assistant is WorkbenchGatewayMessage {
  const calls = assistant?.toolCalls;
  const [offered] = calls ?? [];
  return calls?.length === 1 && offered?.name === call.name && offered.id === call.id;
}
