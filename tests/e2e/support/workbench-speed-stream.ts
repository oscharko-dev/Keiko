import type {
  CodingAppSessionChannelContent,
  CodingAppSessionSafeActivityContent,
} from "@oscharko-dev/keiko-contracts";

export function activeTaskFeed(runId: string): CodingAppSessionSafeActivityContent {
  return {
    kind: "safe-activity",
    feed: {
      schemaVersion: "1",
      availability: "available",
      runId,
      updatedAt: new Date().toISOString(),
      turns: [],
      truncated: false,
      droppedEventCount: 0,
    },
  };
}

// Playwright's route.fulfill delivers the whole body at once. Install this function in the
// page so that the real multiplexed activity reader observes separate delivery times.
export function paceWorkbenchActivity(initial: CodingAppSessionSafeActivityContent): void {
  const { runId } = initial.feed;
  const request = window.fetch.bind(window);
  window.fetch = (input, init): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    const key = url.searchParams.getAll("stream").find((value) => value.startsWith("activity:"));
    if (url.origin !== window.location.origin || url.pathname !== "/api/coding-workbench/streams")
      return request(input, init);
    if (key === undefined) return request(input, init);

    const encoder = new TextEncoder();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    let stop: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller): void {
        const send = (content: CodingAppSessionChannelContent): void => {
          const snapshot = JSON.stringify({ schemaVersion: "1", content });
          const text = `event: snapshot\ndata: ${snapshot}\n\n`;
          const payload = JSON.stringify({ key, text });
          controller.enqueue(encoder.encode(`event: mux\ndata: ${payload}\n\n`));
        };
        send(initial);
        // Twelve characters a second yield about three tokens a second, in the slow band.
        const start = Date.now();
        const timer = window.setInterval(() => {
          const chars = Math.floor(((Date.now() - start) * 12) / 1000);
          send({ kind: "model-progress", runId, step: 1, chars });
        }, 250);
        function onAbort(): void {
          stop();
          controller.close();
        }
        stop = (): void => {
          window.clearInterval(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      },
      cancel(): void {
        stop();
      },
    });
    const headers = { "Content-Type": "text/event-stream" };
    return Promise.resolve(new Response(stream, { headers }));
  };
}
