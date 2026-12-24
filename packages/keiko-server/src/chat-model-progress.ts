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
    return countModelStream(
      (generationObserver) => callStream({ ...request, generationObserver }, signal),
      { step: bounded(turn.count), write, signal },
      now,
    );
  };
}

export interface ModelProgressStep {
  readonly step: number;
  readonly write: (progress: ChatModelProgress) => void;
  /** Once aborted (a Stop or a time limit), nothing more measures the model's speed. */
  readonly signal?: AbortSignal | undefined;
}

/** One meter for Chat and Workbench, including provider-only output and cancellation. */
export function countModelStream(
  start: (heard: (chars: number) => void) => AsyncIterable<GatewayStreamChunk>,
  progress: ModelProgressStep,
  now: () => number = Date.now,
): AsyncIterable<GatewayStreamChunk> {
  const meter = stepMeter(progress, now);
  try {
    return countedStream(start(meter.heard), meter);
  } catch (error) {
    meter.stop();
    throw error;
  }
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
  /** Writes the current count now, if it changed. */
  readonly flush: () => void;
  /** The step ended (answered, failed or cancelled): nothing more is written for it. */
  readonly stop: () => void;
  readonly started: () => boolean;
}

// A count held back by the interval is written when the interval ends, so a burst followed by a
// quiet stretch still reaches the indicator. At most one such write is pending.
function trailingWrite(): {
  readonly schedule: (waitMs: number, write: () => void) => void;
  readonly cancel: () => void;
} {
  let pending: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule: (waitMs, write): void => {
      pending ??= setTimeout(() => {
        pending = undefined;
        write();
      }, waitMs);
    },
    cancel: (): void => {
      if (pending !== undefined) clearTimeout(pending);
      pending = undefined;
    },
  };
}

function stepMeter({ step, write, signal }: ModelProgressStep, now: () => number): StepMeter {
  let previousAttempts = 0;
  let attempt = 0;
  let streamed = 0;
  let written = -1;
  let writtenAt = Number.NEGATIVE_INFINITY;
  let stopped = false;
  const trailing = trailingWrite();
  const chars = (): number => Math.max(previousAttempts + attempt, streamed);
  const report = (force: boolean): void => {
    if (stopped || signal?.aborted === true) return;
    const count = chars();
    if (count === written) return;
    const at = now();
    const wait = CHAT_MODEL_PROGRESS_INTERVAL_MS - (at - writtenAt);
    // The first output of a step is written at once: it ends the wait for the model's first text,
    // which the interval of the step's start frame must not delay.
    if (!force && wait > 0 && written > 0) {
      trailing.schedule(wait, () => {
        report(true);
      });
      return;
    }
    trailing.cancel();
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
    flush: (): void => {
      report(true);
    },
    stop: (): void => {
      stopped = true;
      trailing.cancel();
    },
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
      if (!meter.started()) meter.flush();
      let result: IteratorResult<GatewayStreamChunk>;
      try {
        result = await source.next();
      } catch (error) {
        // The step failed: its pending count is never written after the turn's terminal frame.
        meter.stop();
        throw error;
      }
      if (result.done === true) {
        meter.stop();
        return result;
      }
      const chunk = result.value;
      if (chunk.type === "done") {
        meter.flush();
        meter.stop();
      } else meter.streamed(chunk.token.length);
      return result;
    },
    return: (value?: unknown): Promise<IteratorResult<GatewayStreamChunk>> => {
      meter.stop();
      return source.return === undefined
        ? Promise.resolve({ done: true, value: undefined })
        : source.return(value);
    },
  };
}
