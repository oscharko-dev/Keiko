// Provider payload → NormalizedResponse. The internal contract is strict and small
// so workflows fail closed when a provider response is unsafe or malformed.

import { randomBytes } from "node:crypto";

import {
  MalformedToolCallError,
  ModelRefusalError,
  ProviderOutputExhaustedError,
  type PartialStreamUsage,
} from "@oscharko-dev/keiko-security/errors/gateway";
import type {
  CostClass,
  FinishReason,
  NormalizedResponse,
  NormalizedToolCall,
  UsageMetadata,
} from "./types.js";

export interface UsageSeed {
  readonly requestId: string;
  readonly latencyMs: number;
  readonly costClass: CostClass;
}

const FINISH_REASONS: ReadonlySet<FinishReason> = new Set([
  "stop",
  "tool_calls",
  "length",
  "content_filter",
  "error",
  "cancelled",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function normalizedFinishReason(value: unknown): FinishReason | undefined {
  if (value === "aborted" || value === "insufficient_system_resource") return "error";
  return typeof value === "string" && FINISH_REASONS.has(value as FinishReason)
    ? (value as FinishReason)
    : undefined;
}

// #3878: the provider's own count of reasoning tokens, only when it reports one as a whole
// non-negative number; an absent or malformed count stays absent and is never estimated.
function reportedReasoningTokens(usage: Record<string, unknown>): number | undefined {
  const details = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined;
  const value = details?.reasoning_tokens;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// Prompt-cache tokens the provider reports, and which layout carries them. OpenAI's
// `prompt_tokens_details.cached_tokens` is a subset of `prompt_tokens` (inclusive); Anthropic's
// `cache_read_input_tokens` / `cache_creation_input_tokens` are counted beside the input (exclusive)
// in the native API, but LiteLLM re-exposes them next to an already-summed `prompt_tokens`. The
// layout is therefore decided from what can be proven:
// - cached tokens above `prompt_tokens` cannot be a subset of it, so they are exclusive and the
//   prompt's size is the two added;
// - the OpenAI-shaped `cached_tokens` within `prompt_tokens` is inclusive (LiteLLM also sends the
//   top-level fields beside it): `prompt_tokens` is
//   already the size, no total is needed;
// - top-level cache fields alone within `prompt_tokens` could be either layout (Anthropic-style input
//   5000 with cache_read 3000 is 8000 exclusive, 5000 inclusive). The report is then flagged
//   ambiguous and the gateway does not calibrate from it, so admission stays on the local estimate.
interface PromptLayout {
  readonly totalPromptTokens?: number;
  readonly ambiguous?: true;
}

function reportedPromptLayout(usage: Record<string, unknown>, promptTokens: number): PromptLayout {
  const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  const openAiCached = asCount(details.cached_tokens);
  const anthropicCached =
    asCount(usage.cache_read_input_tokens) + asCount(usage.cache_creation_input_tokens);
  const cached = Math.max(openAiCached, anthropicCached);
  if (cached > promptTokens) return { totalPromptTokens: promptTokens + cached };
  return openAiCached === 0 && anthropicCached > 0 ? { ambiguous: true } : {};
}

type TokenUsage = Omit<PartialStreamUsage, "streamedChars">;

function missingTokenMeasurement(
  promptTokens: number | undefined,
  completionTokens: number | undefined,
): UsageMetadata["unmeasuredTokens"] {
  if (promptTokens === undefined) return completionTokens === undefined ? "both" : "prompt";
  return completionTokens === undefined ? "completion" : undefined;
}

export function normalizedTokenUsage(usage: Record<string, unknown> = {}): TokenUsage {
  const promptTokens = reportedCount(usage.prompt_tokens);
  const completionTokens = reportedCount(usage.completion_tokens);
  const unmeasuredTokens = missingTokenMeasurement(promptTokens, completionTokens);
  const layout = promptTokens === undefined ? {} : reportedPromptLayout(usage, promptTokens);
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    ...(unmeasuredTokens === undefined ? {} : { unmeasuredTokens }),
    ...(layout.totalPromptTokens === undefined
      ? {}
      : { totalPromptTokens: layout.totalPromptTokens }),
    ...(layout.ambiguous === true ? { promptCacheLayoutAmbiguous: true } : {}),
  };
}

export function partialUsageFromAnswer(usage: UsageMetadata): PartialStreamUsage {
  const {
    promptTokens,
    completionTokens,
    totalPromptTokens,
    promptCacheLayoutAmbiguous,
    unmeasuredTokens,
  } = usage;
  return {
    promptTokens,
    completionTokens,
    streamedChars: 0,
    ...(totalPromptTokens === undefined ? {} : { totalPromptTokens }),
    ...(promptCacheLayoutAmbiguous === undefined ? {} : { promptCacheLayoutAmbiguous }),
    ...(unmeasuredTokens === undefined ? {} : { unmeasuredTokens }),
  };
}

/** A partial transport report carries the same measurement presence as a successful answer. */
export function reportedPartialTokenUsage(
  usage: unknown,
  streamedChars: number,
): PartialStreamUsage | undefined {
  if (!isRecord(usage)) return undefined;
  const normalized = normalizedTokenUsage(usage);
  return normalized.unmeasuredTokens === "both" ? undefined : { ...normalized, streamedChars };
}

export function reportedCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function buildUsage(payload: Record<string, unknown>, seed: UsageSeed): UsageMetadata {
  const usage = isRecord(payload.usage) ? payload.usage : {};
  const reasoningTokens = reportedReasoningTokens(usage);
  return {
    requestId: seed.requestId,
    ...normalizedTokenUsage(usage),
    latencyMs: seed.latencyMs,
    costClass: seed.costClass,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

const UTF8 = new TextEncoder();

// The name is provider-controlled and gateway error messages cross to UI-visible
// bodies, so it is admitted into a message only when it is a bounded machine token
// (mirrors the server diagnostics machineToken bound, which this package cannot
// import); URLs, prose, or echoed content are omitted, never rewritten.
const TOOL_NAME_TOKEN_SHAPE = /^[A-Za-z0-9._-]{1,64}$/;

function toolCallLabel(name: string): string {
  return TOOL_NAME_TOKEN_SHAPE.test(name) ? `tool call '${name}'` : "tool call";
}

/** Sent in place of arguments that are valid JSON but no object; deliberately no JSON itself. */
const ARGUMENTS_NOT_AN_OBJECT = "The arguments of a tool call must be one JSON object.";

type ToolCallParser = (raw: unknown) => NormalizedToolCall;

/**
 * Reads a call for the runtime that answers the model itself: arguments that are no JSON object stay
 * text on `unparsedArguments` instead of refusing the whole answer.
 */
function parseToolCallLeniently(raw: unknown): NormalizedToolCall {
  try {
    return parseToolCall(raw);
  } catch (error) {
    if (!(error instanceof MalformedToolCallError) || !isRecord(raw) || !isRecord(raw.function))
      throw error;
    const fn = raw.function;
    const text = typeof fn.arguments === "string" ? fn.arguments : "";
    return {
      id: typeof raw.id === "string" ? raw.id : "",
      name: typeof fn.name === "string" ? fn.name : "",
      arguments: {},
      unparsedArguments: parsesAsJson(text) ? ARGUMENTS_NOT_AN_OBJECT : text,
    };
  }
}

export function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function parseToolCall(raw: unknown): NormalizedToolCall {
  if (!isRecord(raw) || !isRecord(raw.function)) {
    throw new MalformedToolCallError("tool call is missing a function descriptor");
  }
  const fn = raw.function;
  const name = typeof fn.name === "string" ? fn.name : "";
  const id = typeof raw.id === "string" ? raw.id : "";
  const argsText = typeof fn.arguments === "string" ? fn.arguments : "{}";
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsText);
  } catch {
    throw new MalformedToolCallError(`${toolCallLabel(name)} has non-JSON arguments`);
  }
  if (!isRecord(parsed)) {
    throw new MalformedToolCallError(`${toolCallLabel(name)} arguments are not an object`);
  }
  return { id, name, arguments: parsed };
}

/** Reused by the streaming adapter to assemble tool calls from accumulated SSE deltas. */
export function parseNormalizedToolCalls(
  raw: unknown,
  parse: ToolCallParser = parseToolCall,
): readonly NormalizedToolCall[] {
  return Array.isArray(raw) ? normalizeToolCallIds(raw.map((call) => parse(call))) : [];
}

/** Prefix of an id Keiko minted for a call whose provider id it could not use. */
export const SYNTHESIZED_TOOL_CALL_ID_PREFIX = "keiko-call-";
const USABLE_TOOL_CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;

/** The one id shape the catalog bridge carries; the normalizer mints only ids of this shape. */
export function isUsableToolCallId(id: unknown): id is string {
  return typeof id === "string" && USABLE_TOOL_CALL_ID.test(id);
}

// A provider may omit a call id, send one the catalog bridge cannot carry (empty, over 128 characters,
// other characters) or repeat one across parallel calls. None of that is the model's fault, and the
// bridge refuses such a batch whole, which used to end the turn. The first layer that sees the ids
// replaces each unusable or repeated id with `keiko-call-<response>-<position>` that no sibling holds,
// so every valid call of the batch still runs. A usable, first-seen id is never touched. The
// response part is random: the coding runtime keys an invocation by its session and call id, so a
// minted id that a later response repeated would make a new call look like a replay of an old one.
function normalizeToolCallIds(calls: readonly NormalizedToolCall[]): readonly NormalizedToolCall[] {
  const held = new Set<string>();
  const kept = new Set(calls.map((call) => call.id).filter((id) => isUsableToolCallId(id)));
  let response: string | undefined;
  return calls.map((call, position) => {
    if (isUsableToolCallId(call.id) && !held.has(call.id)) {
      held.add(call.id);
      return call;
    }
    response ??= randomBytes(6).toString("hex");
    const id = freeToolCallId(
      `${SYNTHESIZED_TOOL_CALL_ID_PREFIX}${response}-${String(position)}`,
      (candidate) => kept.has(candidate) || held.has(candidate),
    );
    held.add(id);
    return { ...call, id };
  });
}

/** The minted id itself, or the first `-<n>` suffix of it that no call of the turn already uses. */
function freeToolCallId(minted: string, taken: (candidate: string) => boolean): string {
  if (!taken(minted)) return minted;
  let attempt = 1;
  while (taken(`${minted}-${String(attempt)}`)) attempt += 1;
  return `${minted}-${String(attempt)}`;
}

// A tool call whose arguments were cut off by the output budget is not a model error: the provider
// stopped at `finish_reason: "length"` mid-arguments (a large file written in one call). It takes the
// existing output-exhausted path, so the one steered repair applies and the cause stays visible,
// instead of ending the turn as a malformed call. A call that is malformed for any other finish
// reason stays a MalformedToolCallError.
function parseToolCallsOrExhaustion(
  message: Record<string, unknown>,
  finishReason: FinishReason,
  modelId: string,
  secrets: readonly string[],
  partialUsage: () => PartialStreamUsage,
): readonly NormalizedToolCall[] {
  try {
    return parseNormalizedToolCalls(message.tool_calls);
  } catch (error) {
    if (finishReason !== "length" || !(error instanceof MalformedToolCallError)) throw error;
    const exhausted = new ProviderOutputExhaustedError(modelId, secrets);
    exhausted.partialUsage = partialUsage();
    throw exhausted;
  }
}

function parseStructuredOutput(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function assertNotRefusal(message: Record<string, unknown>, finishReason: FinishReason): void {
  if (finishReason === "content_filter") {
    throw new ModelRefusalError("provider filtered the model response");
  }
  const refusal = message.refusal;
  if (typeof refusal === "string" && refusal.length > 0) {
    throw new ModelRefusalError("provider refused the model request");
  }
}

function firstChoice(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return undefined;
  }
  return isRecord(choices[0]) ? choices[0] : undefined;
}

function textPart(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!isRecord(value)) {
    return "";
  }
  if (typeof value.text === "string") {
    return value.text;
  }
  return typeof value.content === "string" ? value.content : "";
}

export function textFromContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value.map(textPart).join("");
}

// #3878: LiteLLM normalises a provider's reasoning (a reasoning parser behind vLLM, Anthropic
// thinking) as `reasoning_content` on a message or a streamed delta; a server that names it
// `reasoning` is read the same way, and `reasoning_content` wins when both are present. Only
// non-empty text counts, and the answer's `content` never absorbs it.
export function reasoningText(record: Record<string, unknown>): string | undefined {
  for (const value of [record.reasoning_content, record.reasoning]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/**
 * Whether an answer carried model reasoning, as the reasoning text it holds or the bytes its usage
 * recorded (the text is gone once a surface that does not display reasoning discarded it). The one
 * definition behind the reasoning disposition of a completion line and behind the empty answer the
 * gateway steers a repair for (#3873, F23).
 */
export function carriedReasoning(response: NormalizedResponse): boolean {
  return response.reasoning !== undefined || (response.usage.reasoningBytes ?? 0) > 0;
}

function firstMessage(payload: Record<string, unknown>): Record<string, unknown> {
  const choice = firstChoice(payload);
  return choice !== undefined && isRecord(choice.message) ? choice.message : {};
}

/** The reasoning a whole chat-completion body carries, read exactly as normalization reads it. */
export function reasoningOfChatPayload(rawPayload: unknown): string | undefined {
  return reasoningText(firstMessage(isRecord(rawPayload) ? rawPayload : {}));
}

export function normalizeChatResponse(
  rawPayload: unknown,
  modelId: string,
  seed: UsageSeed,
  expectStructured = false,
  secrets: readonly string[] = [],
): NormalizedResponse {
  const payload = isRecord(rawPayload) ? rawPayload : {};
  const usage = buildUsage(payload, seed);
  const choice = firstChoice(payload);
  const message = firstMessage(payload);
  const reportedFinish = normalizedFinishReason(choice?.finish_reason);
  const finishReason = reportedFinish ?? "stop";
  const unreported =
    reportedFinish === undefined ? ({ finishReasonUnreported: true } as const) : {};
  assertNotRefusal(message, finishReason);
  const toolCalls = parseToolCallsOrExhaustion(
    message,
    finishReason,
    modelId,
    secrets,
    () => reportedPartialTokenUsage(payload.usage, 0) ?? partialUsageFromAnswer(usage),
  );
  const content = textFromContent(message.content);
  const structuredOutput =
    expectStructured && content.length > 0 ? parseStructuredOutput(content) : null;
  const reasoning = reasoningText(message);
  if (reasoning === undefined) {
    return { modelId, content, finishReason, ...unreported, toolCalls, structuredOutput, usage };
  }
  return {
    modelId,
    content,
    finishReason,
    ...unreported,
    toolCalls,
    structuredOutput,
    usage: { ...usage, reasoningBytes: UTF8.encode(reasoning).byteLength },
    reasoning,
  };
}

/**
 * The same answer with its tool calls read leniently (`parseToolCallLeniently`), for a runtime that
 * answers the model's malformed call itself. An answer cut off by its output budget never gets here.
 */
export function normalizeForHandBack(
  rawPayload: unknown,
  modelId: string,
  seed: UsageSeed,
  secrets: readonly string[] = [],
): NormalizedResponse {
  const payload = isRecord(rawPayload) ? rawPayload : {};
  const calls = parseNormalizedToolCalls(firstMessage(payload).tool_calls, parseToolCallLeniently);
  return {
    ...normalizeChatResponse(withoutToolCalls(payload), modelId, seed, false, secrets),
    toolCalls: calls,
  };
}

function withoutToolCalls(payload: Record<string, unknown>): Record<string, unknown> {
  const message = { ...firstMessage(payload), tool_calls: undefined };
  return { ...payload, choices: [{ ...firstChoice(payload), message }] };
}

/** Apply the captured catalog binding after the existing provider-secret redaction. */
export function bindNormalizedToolCalls(
  response: NormalizedResponse,
  bind: (calls: readonly NormalizedToolCall[]) => readonly NormalizedToolCall[],
): NormalizedResponse {
  return { ...response, toolCalls: bind(response.toolCalls) };
}
