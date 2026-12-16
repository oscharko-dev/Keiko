// Parallel Coding Workbenches: the page reads every Workbench stream over one connection,
// `GET /api/coding-workbench/streams?stream=run:<runId>[@<cursor>]&stream=activity:<slot>`. A mocked
// run stream answers in that connection's own framing: one `mux` frame per chunk of the stream's
// text. Streams a mock does not serve get no frame, as a stream with nothing to say yet.

export const WORKBENCH_STREAMS_ROUTE = "**/api/coding-workbench/streams?**";

/** The run a page asks the connection for, with the cursor it resumes after, if any. */
export function requestedRunStream(
  url: string,
  runId: string,
): { readonly cursor: string | undefined } | undefined {
  const streams = new URL(url).searchParams.getAll("stream");
  const key = `run:${runId}`;
  const stream = streams.find((entry) => entry === key || entry.startsWith(`${key}@`));
  if (stream === undefined) return undefined;
  const at = stream.indexOf("@");
  return { cursor: at === -1 ? undefined : stream.slice(at + 1) };
}

/** One run stream's SSE text as the connection carries it. */
export function multiplexedRunStream(runId: string, text: string): string {
  return `event: mux\ndata: ${JSON.stringify({ key: `run:${runId}`, text })}\n\n`;
}
