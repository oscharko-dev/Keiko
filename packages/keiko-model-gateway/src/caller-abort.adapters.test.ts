import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestOpenAIEmbedding,
  requestOpenAIEmbeddingBatch,
  resetStrictGatewayMemoForTests,
} from "./openai-embedding-adapter.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import { requestRealtimeNegotiation } from "./realtime-voice-adapter.js";
import { requestLiteLLMRerank } from "./rerank-adapter.js";
import { requestSpeechToText } from "./speech-to-text-adapter.js";
import { requestTextToSpeech, requestTextToSpeechStream } from "./text-to-speech-adapter.js";

interface Fixture {
  readonly apiKey: string;
  readonly endpoint: string;
  readonly modelId: string;
  readonly correlationId: string;
  readonly logContext: { readonly correlationId: string };
  readonly log: { write(event: ModelGatewayLogEvent): void };
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

function fixture(
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  events: ModelGatewayLogEvent[],
): Fixture {
  const correlationId = "abort-fixture";
  return {
    apiKey: "test-placeholder",
    endpoint: "https://abort-fixture.example.invalid/v1",
    modelId: "synthetic-deployment",
    correlationId,
    logContext: { correlationId },
    log: {
      write(event: ModelGatewayLogEvent): void {
        events.push(event);
      },
    },
    signal,
    fetchImpl,
  };
}

type Outcome = Promise<{ readonly ok: boolean }>;
type Request = (request: Fixture) => Outcome;
const requests: readonly (readonly [string, Request, string | undefined])[] = [
  [
    "embedding",
    (req): Outcome => requestOpenAIEmbedding({ ...req, input: "sample" }),
    "embedding.request.failed",
  ],
  [
    "batch",
    (req): Outcome => requestOpenAIEmbeddingBatch({ ...req, inputs: ["one", "two"] }),
    "embedding.batch.degrade-skipped",
  ],
  [
    "reranker",
    (req): Outcome =>
      requestLiteLLMRerank({ ...req, query: "sample", documents: ["one", "two"], topN: 2 }),
    undefined,
  ],
  [
    "recognition",
    (req): Outcome =>
      requestSpeechToText({ ...req, audio: Uint8Array.of(1), mimeType: "audio/wav" }),
    "speech.stt.request.completed",
  ],
  [
    "speech",
    (req): Outcome => requestTextToSpeech({ ...req, voice: "fixture", input: "sample" }),
    "speech.tts.request.completed",
  ],
  [
    "speech stream",
    (req): Outcome => requestTextToSpeechStream({ ...req, voice: "fixture", input: "sample" }),
    "speech.tts.request.completed",
  ],
  [
    "realtime",
    (req): Outcome =>
      requestRealtimeNegotiation({ ...req, transcriptionModel: "fixture", offerSdp: "v=0\r\n" }),
    undefined,
  ],
];

afterEach(() => {
  vi.restoreAllMocks();
  resetStrictGatewayMemoForTests();
});

describe.each(requests)("%s request abort origin", (label, send, operation) => {
  it.each(["caller", "provider"] as const)(
    "keeps the first %s deadline through dispatch",
    async (first) => {
      const caller = new AbortController();
      const provider = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(provider.signal);
      const order = first === "caller" ? [caller, provider] : [provider, caller];
      const fetchImpl = vi.fn((): Promise<Response> => {
        for (const controller of order) controller.abort(new DOMException("same", "TimeoutError"));
        return Promise.reject(new DOMException("closed", "AbortError"));
      });
      const result = await send(fixture(caller.signal, fetchImpl, []));
      expect(result).toMatchObject({
        ok: false,
        kind: first === "caller" ? "cancelled" : "timeout",
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
    },
  );

  it.each(["caller", "provider"] as const)(
    "attributes a %s deadline during the response read",
    async (source) => {
      const caller = new AbortController();
      const provider = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(provider.signal);
      const origin = source === "caller" ? caller : provider;
      const kind = source === "caller" ? "cancelled" : "timeout";
      const events: ModelGatewayLogEvent[] = [];
      const fetchImpl = vi.fn((): Promise<Response> =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller): void {
                  origin.abort(new DOMException("caller detail", "TimeoutError"));
                  controller.error(new DOMException("read closed", "AbortError"));
                },
              },
              { highWaterMark: 0 },
            ),
          ),
        ),
      );
      const result = await send(fixture(caller.signal, fetchImpl, events));
      expect(result).toMatchObject({ ok: false, kind });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const op =
        label === "batch" && kind === "timeout" ? "embedding.batch.invalid-response" : operation;
      if (op !== undefined) {
        expect(events.find((event) => event.op === op)).toMatchObject({
          errorKind: kind,
          correlationId: "abort-fixture",
        });
      }
      if (label === "speech stream") {
        expect(events.find((event) => event.op === "speech.tts.stream.peek.failed")).toMatchObject({
          level: kind === "cancelled" ? "warn" : "error",
          errorKind: kind,
          correlationId: "abort-fixture",
        });
      }
      expect(JSON.stringify(events)).not.toContain("caller detail");
    },
  );
});
