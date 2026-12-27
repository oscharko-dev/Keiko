import type { NormalizedToolCall } from "@oscharko-dev/keiko-model-gateway";
import { MalformedToolCallError } from "@oscharko-dev/keiko-security/errors/gateway";
import { OPENCODE_INVALID_ARGUMENTS_PREFIX } from "./coding-runtime/opencodeV2History.js";

/**
 * A model that calls a tool it was not offered, or sends arguments the tool does not take, gets a
 * refused tool result from the coding runtime and the turn goes on (ADR-0003). The refusals of
 * Keiko's own tools say only `invalid`, and the runtime's own ones do not say what the tool takes.
 * Here each refused call of the transcript is told what was wrong and what is offered, and the
 * rounds that brought nothing but such calls are counted.
 *
 * Both are read from the transcript of the request alone: the runtime sends the whole history each
 * time, so an earlier round keeps the same text in every later request and a restart loses nothing.
 */

/**
 * Rounds in a row in which every call was a mistake before the turn ends. Generous on purpose: a
 * self-hosted model may need several tries, and only a loop repeats a mistake this often after it was
 * told each time what is offered. A message of the person starts the count again.
 */
export const MODEL_MISTAKE_ROUND_BOUND = 20;

/** The runtime's own refusals that already tell the model exactly what to do. */
const UNREADABLE_ARGUMENTS_ERROR_TYPE = "tool.input-json";
/** The start of its refusal of a name it has no tool for (pinned on the real binary). */
const UNAVAILABLE_TOOL_PREFIX = "No tool named ";

interface TranscriptMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly contentParts?: readonly unknown[] | undefined;
  readonly toolCalls?: readonly NormalizedToolCall[] | undefined;
  readonly toolCallId?: string | undefined;
}

export type ToolCallCorrector = (
  call: Pick<NormalizedToolCall, "id" | "name" | "arguments">,
) => string | undefined;

export interface CorrectedTranscript<Message extends TranscriptMessage> {
  readonly messages: readonly Message[];
  /** Refused calls that carry a correction in `messages`. */
  readonly correctedToolCallCount: number;
  /** Rounds at the end of the transcript that brought nothing but mistaken calls. */
  readonly mistakenToolRoundCount: number;
}

type RefusedCall = "explained" | "unavailable" | "unexplained";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsedResult(content: string): unknown {
  // Only a result that is one JSON object can be a refusal; everything else is a tool's own output.
  if (!content.startsWith("{")) return undefined;
  try {
    return JSON.parse(content);
  } catch {
    return undefined;
  }
}

/** Whether a tool result refuses its call, and whether it already says what to do instead. */
function refusedCall(message: TranscriptMessage): RefusedCall | undefined {
  if (message.contentParts !== undefined) return undefined;
  const result = parsedResult(message.content);
  if (!isRecord(result)) return undefined;
  const { error } = result;
  if (!isRecord(error)) return result.status === "invalid" ? "unexplained" : undefined;
  if (error.type === UNREADABLE_ARGUMENTS_ERROR_TYPE) return "explained";
  const text = typeof error.message === "string" ? error.message : "";
  if (text.startsWith(OPENCODE_INVALID_ARGUMENTS_PREFIX)) return "explained";
  return text.startsWith(UNAVAILABLE_TOOL_PREFIX) ? "unavailable" : "unexplained";
}

interface OpenRound {
  readonly calls: ReadonlyMap<string, NormalizedToolCall>;
  readonly mistaken: Set<string>;
}

function openRound(message: TranscriptMessage): OpenRound | undefined {
  const calls = message.toolCalls ?? [];
  if (message.role !== "assistant" || calls.length === 0) return undefined;
  return { calls: new Map(calls.map((call) => [call.id, call])), mistaken: new Set() };
}

function closedRoundCount(count: number, round: OpenRound | undefined): number {
  if (round === undefined) return count;
  return round.mistaken.size === round.calls.size ? count + 1 : 0;
}

/** Walks one transcript once; `count` holds the mistaken rounds in a row up to the open one. */
class MistakeReader<Message extends TranscriptMessage> {
  private readonly messages: Message[] = [];
  private corrected = 0;
  private count = 0;
  private round: OpenRound | undefined;

  public constructor(private readonly correct: ToolCallCorrector) {}

  public read(message: Message): void {
    if (message.role === "tool") {
      this.messages.push(this.answered(message));
      return;
    }
    this.messages.push(message);
    if (message.role === "system") return;
    this.count = message.role === "user" ? 0 : closedRoundCount(this.count, this.round);
    this.round = openRound(message);
  }

  public result(): CorrectedTranscript<Message> {
    return {
      messages: this.messages,
      correctedToolCallCount: this.corrected,
      mistakenToolRoundCount: closedRoundCount(this.count, this.round),
    };
  }

  private answered(message: Message): Message {
    const { round } = this;
    const call = round?.calls.get(message.toolCallId ?? "");
    const refused = refusedCall(message);
    if (round === undefined || call === undefined || refused === undefined) return message;
    const correction = refused === "explained" ? undefined : this.correct(call);
    // A refusal of a call the offer accepts is a failure of the tool, not a mistake of the model.
    if (correction !== undefined || refused !== "unexplained") round.mistaken.add(call.id);
    if (correction === undefined) return message;
    this.corrected += 1;
    return { ...message, content: `${message.content}\n\n${correction}` };
  }
}

export function withModelMistakeCorrections<Message extends TranscriptMessage>(
  messages: readonly Message[],
  correct: ToolCallCorrector,
): CorrectedTranscript<Message> {
  const reader = new MistakeReader<Message>(correct);
  for (const message of messages) reader.read(message);
  return reader.result();
}

/** Ends the turn as an invalid tool call once a model only repeats its mistakes. */
export function assertModelMistakesBounded(mistakenToolRoundCount: number): void {
  if (mistakenToolRoundCount < MODEL_MISTAKE_ROUND_BOUND) return;
  throw new MalformedToolCallError(
    "model kept calling tools it was not offered or with arguments they do not take",
  );
}
