import { describe, expect, it, vi } from "vitest";
import type { GatewayStreamChunk, NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  CHAT_MODEL_PROGRESS_INTERVAL_MS,
  withChatModelProgress,
  type ChatModelProgress,
} from "./chat-model-progress.js";

type CallStream = NonNullable<ModelPort["callStream"]>;

const DONE = {
  type: "done",
  response: { content: "abcdef" } as unknown as NormalizedResponse,
} as const satisfies GatewayStreamChunk;

// Each chunk advances the clock by its own step, so the throttle sees a scripted timeline.
function scripted(
  chunks: readonly (readonly [GatewayStreamChunk, number])[],
  clock: { at: number },
): CallStream {
  return () =>
    (async function* stream(): AsyncIterable<GatewayStreamChunk> {
      for (const [chunk, advance] of chunks) {
        clock.at += advance;
        yield await Promise.resolve(chunk);
      }
    })();
}

async function drain(stream: AsyncIterable<GatewayStreamChunk>): Promise<GatewayStreamChunk[]> {
  const chunks: GatewayStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

const REQUEST = { modelId: "m", messages: [] } as unknown as Parameters<CallStream>[0];

describe("withChatModelProgress", () => {
  it("announces each step, counts answer and reasoning, throttles, and reports the end", async () => {
    const clock = { at: 1000 };
    const frames: ChatModelProgress[] = [];
    const counted = withChatModelProgress(
      scripted(
        [
          [{ type: "reasoning", token: "ab" }, 10],
          [{ type: "delta", token: "cde" }, CHAT_MODEL_PROGRESS_INTERVAL_MS],
          [{ type: "delta", token: "f" }, 10],
          [DONE, 10],
        ],
        clock,
      ),
      (progress) => {
        frames.push(progress);
      },
      { count: 0 },
      () => clock.at,
    );
    const chunks = await drain(counted(REQUEST, new AbortController().signal));
    expect(chunks).toHaveLength(4);
    // The step's first output is written at once (Codex review #15), later ones at most every
    // interval, and the end forces the last count.
    expect(frames).toEqual([
      { step: 1, chars: 0 },
      { step: 1, chars: 2 },
      { step: 1, chars: 5 },
      { step: 1, chars: 6 },
    ]);
  });

  it("continues the turn's step count across calls and attempts, and never sends text", async () => {
    const clock = { at: 0 };
    const frames: ChatModelProgress[] = [];
    const steps = { count: 0 };
    const source = scripted(
      [
        [{ type: "delta", token: "secret answer" }, 1],
        [DONE, 1],
      ],
      clock,
    );
    const write = (progress: ChatModelProgress): void => {
      frames.push(progress);
    };
    await drain(
      withChatModelProgress(
        source,
        write,
        steps,
        () => clock.at,
      )(REQUEST, new AbortController().signal),
    );
    await drain(
      withChatModelProgress(
        source,
        write,
        steps,
        () => clock.at,
      )(REQUEST, new AbortController().signal),
    );
    expect(frames.map((frame) => frame.step)).toEqual([1, 1, 2, 2]);
    expect(JSON.stringify(frames)).not.toContain("secret");
    expect(frames.every((frame) => Object.keys(frame).sort().join() === "chars,step")).toBe(true);
  });

  it("hands the turn's return straight to the provider's iterator, even with a read pending", async () => {
    const release = vi.fn(() =>
      Promise.resolve({ done: true, value: undefined } as IteratorResult<GatewayStreamChunk>),
    );
    const source: CallStream = () => ({
      [Symbol.asyncIterator]: (): AsyncIterator<GatewayStreamChunk> => ({
        next: () => new Promise<IteratorResult<GatewayStreamChunk>>(() => undefined),
        return: release,
      }),
    });
    const iterator = withChatModelProgress(source, () => undefined)(
      REQUEST,
      new AbortController().signal,
    )[Symbol.asyncIterator]();
    void iterator.next();
    await iterator.return?.();
    expect(release).toHaveBeenCalledOnce();
  });

  it("follows what the gateway heard while redaction still holds the text back", async () => {
    const clock = { at: 0 };
    const frames: ChatModelProgress[] = [];
    const held: CallStream = (request) =>
      (async function* stream(): AsyncIterable<GatewayStreamChunk> {
        // Three attempts, each announced with 0 (Codex review #14): the retries' first counts are
        // smaller than, equal to and larger than the attempt before; nothing is published until
        // the paragraph ends.
        for (const [heard, advance] of [
          [0, 0],
          [20, CHAT_MODEL_PROGRESS_INTERVAL_MS],
          [40, CHAT_MODEL_PROGRESS_INTERVAL_MS],
          [0, 0],
          [10, CHAT_MODEL_PROGRESS_INTERVAL_MS],
          [0, 0],
          [10, CHAT_MODEL_PROGRESS_INTERVAL_MS],
          [0, 0],
          [50, CHAT_MODEL_PROGRESS_INTERVAL_MS],
        ] as const) {
          clock.at += advance;
          request.generationObserver?.(heard);
          await Promise.resolve();
        }
        yield { type: "delta", token: "x".repeat(30) };
        yield DONE;
      })();
    const counted = withChatModelProgress(
      held,
      (progress) => {
        frames.push(progress);
      },
      { count: 0 },
      () => clock.at,
    );
    await drain(counted(REQUEST, new AbortController().signal));
    expect(frames).toEqual([
      { step: 1, chars: 0 },
      { step: 1, chars: 20 },
      { step: 1, chars: 40 },
      { step: 1, chars: 50 },
      { step: 1, chars: 60 },
      { step: 1, chars: 110 },
    ]);
  });

  // Adversarial review 2026-12-12: a count held back by the interval reaches the indicator when the
  // interval ends, and a step that ended writes nothing more.
  it("writes a held-back count when the interval ends, and nothing after the step failed", async () => {
    vi.useFakeTimers();
    try {
      const frames: ChatModelProgress[] = [];
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const failing: CallStream = (request) =>
        (async function* stream(): AsyncIterable<GatewayStreamChunk> {
          request.generationObserver?.(10);
          request.generationObserver?.(25);
          yield { type: "delta", token: "x" };
          await gate;
          request.generationObserver?.(40);
          throw new Error("synthetic provider failure");
        })();
      const counted = withChatModelProgress(failing, (progress) => {
        frames.push(progress);
      });
      const reading = drain(counted(REQUEST, new AbortController().signal));
      await vi.advanceTimersByTimeAsync(0);
      // The first output is written at once; the next one arrived inside the interval.
      expect(frames).toEqual([
        { step: 1, chars: 0 },
        { step: 1, chars: 10 },
      ]);
      await vi.advanceTimersByTimeAsync(CHAT_MODEL_PROGRESS_INTERVAL_MS);
      expect(frames).toEqual([
        { step: 1, chars: 0 },
        { step: 1, chars: 10 },
        { step: 1, chars: 25 },
      ]);
      open();
      await expect(reading).rejects.toThrow("synthetic provider failure");
      const settled = frames.length;
      await vi.advanceTimersByTimeAsync(10 * CHAT_MODEL_PROGRESS_INTERVAL_MS);
      expect(frames).toHaveLength(settled);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards pending and late speed samples when the caller deadline fires before stream cleanup", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const frames: ChatModelProgress[] = [];
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const held: CallStream = (request) =>
        (async function* stream(): AsyncIterable<GatewayStreamChunk> {
          request.generationObserver?.(10);
          request.generationObserver?.(25);
          yield { type: "delta", token: "x" };
          await gate;
          request.generationObserver?.(40);
          yield DONE;
        })();
      const counted = withChatModelProgress(held, (progress) => {
        frames.push(progress);
      });
      const reading = drain(counted(REQUEST, controller.signal));
      await vi.advanceTimersByTimeAsync(0);
      controller.abort(new DOMException("Caller deadline", "TimeoutError"));
      await vi.advanceTimersByTimeAsync(CHAT_MODEL_PROGRESS_INTERVAL_MS);
      open();
      await reading;
      expect(frames).toEqual([
        { step: 1, chars: 0 },
        { step: 1, chars: 10 },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
