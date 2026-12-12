import {
  resetWorkbenchStreamMultiplexerForTests,
  WorkbenchStreamMultiplexer,
} from "../lib/workbench-stream-multiplexer";

/** One page connection a test serves: the streams it carries, and a way to write and end it. */
export interface ServedWorkbenchConnection {
  readonly streams: readonly string[];
  readonly signal: AbortSignal | undefined;
  readonly send: (key: string, text: string) => void;
  readonly end: (key: string, refusal?: { status: number; code?: string }) => void;
  readonly drop: () => void;
}

/**
 * Installs a page multiplexer whose connection the test serves itself, and returns the
 * connections it opened, newest last. Call {@link resetWorkbenchStreamMultiplexerForTests} with no
 * argument afterwards.
 */
function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

export function serveWorkbenchStreamConnections(): ServedWorkbenchConnection[] {
  const served: ServedWorkbenchConnection[] = [];
  const encoder = new TextEncoder();
  const connectionFetch: typeof fetch = (input, init) => {
    const url = new URL(requestUrl(input), "http://127.0.0.1");
    const signal = init?.signal ?? undefined;
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        body = controller;
        signal?.addEventListener("abort", () => {
          controller.error(new DOMException("aborted", "AbortError"));
        });
      },
    });
    const write = (event: string, data: unknown): void => {
      body?.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    };
    served.push({
      streams: url.searchParams.getAll("stream"),
      signal,
      send: (key, text) => {
        write("mux", { key, text });
      },
      end: (key, refusal) => {
        write("mux-end", { key, ...refusal });
      },
      drop: () => {
        body?.close();
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  };
  resetWorkbenchStreamMultiplexerForTests(new WorkbenchStreamMultiplexer(connectionFetch));
  return served;
}

/** The connections still open. */
export function openWorkbenchConnections(
  served: readonly ServedWorkbenchConnection[],
): readonly ServedWorkbenchConnection[] {
  return served.filter((connection) => connection.signal?.aborted !== true);
}
