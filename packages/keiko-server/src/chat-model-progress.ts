import { DESKTOP_CHAT_MODEL_PROGRESS_MAX } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { GatewayStreamChunk } from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";

/** The shortest gap between two `model-progress` frames of one turn. */
export const CHAT_MODEL_PROGRESS_INTERVAL_MS = 500;

export interface ChatModelProgress {
  readonly step: number;
  readonly chars: number;
}

type CallStream = NonNullable<ModelPort["callStream"]>;

function bounded(count: number): number {
  return Math.min(count, DESKTOP_CHAT_MODEL_PROGRESS_MAX);
}

/**
 * Counts what the model produces in each of a Chat turn's model calls (Codex review 2026-12-12):
 * the Chat's speed indicator measures these counts instead of the text the browser shows, which the
 * redaction publishes only at paragraph boundaries and a tool round only at its end. Each call is
 * one step, counted from 1, announced with 0 characters when the call starts. The count is what the
 * gateway heard the provider stream (`generationObserver`: answer, reasoning and tool-call
 * arguments, before any redaction holds text back), or the streamed chunks where that is more; a
 * gateway retry inside the call continues the count. Only counts leave here, at most every
 * `CHAT_MODEL_PROGRESS_INTERVAL_MS` and once more when the call ends; a frame that could not be
 * written changes nothing about the call.
 */
export function withChatModelProgress(
  callStream: CallStream,
  write: (progress: ChatModelProgress) => void,
  steps?: ChatModelSteps,
  now: () => number = Date.now,
): CallStream {
  const turn = steps ?? { count: 0 };
  return (request, signal) => {
    turn.count += 1;
    const meter = stepMeter(bounded(turn.count), write, now);
    const observed = { ...request, generationObserver: meter.heard };
    return countedStream(callStream(observed, signal), meter);
  };
}

/** The turn's own step count, shared by every attempt of the turn (a context-window retry too). */
export interface ChatModelSteps {
  count: number;
}

interface StepMeter {
  /** The gateway's running count of one attempt; a new attempt starts again from 0. */
  readonly heard: (generatedChars: number) => void;
  /** Characters of one streamed chunk. */
  readonly streamed: (chars: number) => void;
  readonly report: (force: boolean) => void;
  readonly started: () => boolean;
}

function stepMeter(
  step: number,
  write: (progress: ChatModelProgress) => void,
  now: () => number,
): StepMeter {
  let previousAttempts = 0;
  let attempt = 0;
  let streamed = 0;
  let written = -1;
  let writtenAt = Number.NEGATIVE_INFINITY;
  const chars = (): number => Math.max(previousAttempts + attempt, streamed);
  const report = (force: boolean): void => {
    const count = chars();
    if (count === written) return;
    const at = now();
    if (!force && at - writtenAt < CHAT_MODEL_PROGRESS_INTERVAL_MS) return;
    written = count;
    writtenAt = at;
    write({ step, chars: bounded(count) });
  };
  return {
    heard: (generatedChars): void => {
      if (generatedChars < attempt) previousAttempts += attempt;
      attempt = generatedChars;
      report(false);
    },
    streamed: (count): void => {
      streamed += count;
      report(false);
    },
    report,
    started: (): boolean => written >= 0,
  };
}

// A plain iterator, not a generator: the turn's `return()` reaches the provider's iterator at once,
// even while a `next()` is pending, so cancelling a turn releases its provider stream as before.
function countedStream(
  stream: AsyncIterable<GatewayStreamChunk>,
  meter: StepMeter,
): AsyncIterable<GatewayStreamChunk> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<GatewayStreamChunk> =>
      countedIterator(stream[Symbol.asyncIterator](), meter),
  };
}

function countedIterator(
  source: AsyncIterator<GatewayStreamChunk>,
  meter: StepMeter,
): AsyncIterator<GatewayStreamChunk> {
  return {
    next: async (): Promise<IteratorResult<GatewayStreamChunk>> => {
      // The step starts when the model is asked, so the Chat measures its wait from here, not from
      // the previous step's last text or a tool call's result.
      if (!meter.started()) meter.report(true);
      const result = await source.next();
      if (result.done === true) return result;
      const chunk = result.value;
      if (chunk.type === "done") meter.report(true);
      else meter.streamed(chunk.token.length);
      return result;
    },
    return: (value?: unknown): Promise<IteratorResult<GatewayStreamChunk>> =>
      source.return === undefined
        ? Promise.resolve({ done: true, value: undefined })
        : source.return(value),
  };
}
