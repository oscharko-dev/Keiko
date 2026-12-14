// Parallel Coding Workbenches (owner decision 2026-12-12): a browser keeps at most six HTTP/1.1
// connections per origin, and every open Workbench used to hold two of them for as long as it ran
// (its run's event stream and its activity stream). Five Workbenches therefore waited for a free
// connection. This route carries every Workbench stream of one page over ONE connection: each
// requested stream runs through its own, unchanged handler against a stream double, and every
// chunk that handler writes is forwarded as one `mux` frame naming the stream it belongs to.
// Flow control, heartbeats, cursors and session checks stay the per-stream handlers' own.
import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { isCodingSafeActivityIdentifier } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import {
  MAX_PARALLEL_SESSION_LIMIT,
  parseWorkbenchSlot,
  WORKBENCH_SLOT_HEADER,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { handleCodingAppSessionChannelStream } from "./coding-app-session/codingAppSessionRoutes.js";
import { handleCodingRuntimeEvents } from "./coding-runtime/codingRuntimeRoutes.js";
import { CORRELATION_RESPONSE_HEADER, correlationIdOrUnknown } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import type { UiHandlerDeps } from "./deps.js";
import { depsRoot } from "./request-deps-root.js";
import { getServerLogger } from "./observability/index.js";
import { STREAMING } from "./route-outcome.js";
import type { HandlerOutcome, RouteContext, RouteResult } from "./routes.js";
import { openSseResponse, startSseHeartbeat } from "./sse.js";
import { awaitSseDrain, endSseStreamIfAuthorityEnded, recordSseStreamFrame } from "./sse-write.js";
import { logWorkbenchSlotRefused, selectWorkbenchRequest } from "./workbench-selection.js";

export const WORKBENCH_STREAM_MULTIPLEX_PATH = "/api/coding-workbench/streams";
/** The query parameter naming one stream: `run:<runId>`, `run:<runId>@<cursor>` or `activity:<slot>`. */
export const WORKBENCH_STREAM_PARAM = "stream";
/** Two streams per Workbench at the largest limit: a request asking for more is malformed. */
export const WORKBENCH_STREAM_MULTIPLEX_MAX = 2 * MAX_PARALLEL_SESSION_LIMIT;
const CURSOR_MAX_LENGTH = 256;

/**
 * One stream a page asks for. `key` names the stream itself (`run:<runId>`, `activity:<slot>`),
 * never the cursor it resumes after, so its frames reach the reader whatever cursor it sent.
 */
export type WorkbenchStreamRequest =
  | { readonly kind: "run"; readonly key: string; readonly runId: string; readonly cursor?: string }
  | { readonly kind: "activity"; readonly key: string; readonly slot: number };

function parseRunStream(rest: string): WorkbenchStreamRequest | undefined {
  const at = rest.indexOf("@");
  const runId = at === -1 ? rest : rest.slice(0, at);
  if (!isCodingSafeActivityIdentifier(runId)) return undefined;
  const key = `run:${runId}`;
  if (at === -1) return { kind: "run", key, runId };
  const cursor = rest.slice(at + 1);
  if (cursor.length === 0 || cursor.length > CURSOR_MAX_LENGTH || /\s/u.test(cursor)) {
    return undefined;
  }
  return { kind: "run", key, runId, cursor };
}

function parseStream(key: string): WorkbenchStreamRequest | undefined {
  if (key.startsWith("run:")) return parseRunStream(key.slice("run:".length));
  if (!key.startsWith("activity:")) return undefined;
  const slot = parseWorkbenchSlot(key.slice("activity:".length));
  return slot === undefined ? undefined : { kind: "activity", key, slot };
}

/** The streams a request names, or `undefined` when any is malformed, repeated or too many. */
export function parseWorkbenchStreamRequests(
  url: URL,
): readonly WorkbenchStreamRequest[] | undefined {
  const keys = url.searchParams.getAll(WORKBENCH_STREAM_PARAM);
  if (keys.length === 0 || keys.length > WORKBENCH_STREAM_MULTIPLEX_MAX) return undefined;
  if (new Set(keys).size !== keys.length) return undefined;
  const streams: WorkbenchStreamRequest[] = [];
  for (const key of keys) {
    const stream = parseStream(key);
    if (stream === undefined) return undefined;
    streams.push(stream);
  }
  // One stream per run and per Workbench: two cursors for one run would race each other.
  const identities = new Set(streams.map((stream) => stream.key));
  return identities.size === streams.length ? streams : undefined;
}

/** One `mux` frame: the stream's key and the exact text its handler wrote, as one JSON line. */
function muxFrame(key: string, text: string): string {
  return `event: mux\ndata: ${JSON.stringify({ key, text })}\n\n`;
}

/** Writes one frame on the page's connection, counted on that connection's own stream line. */
function writeOuter(
  outer: ServerResponse,
  frame: string,
  correlationId: string | undefined,
): boolean {
  if (outer.destroyed || outer.writableEnded) return false;
  // Every frame is checked against the page's browser session, as each stream's own route did.
  if (endSseStreamIfAuthorityEnded(outer)) return false;
  recordSseStreamFrame(outer, frame, correlationId);
  const accepted = outer.write(frame);
  // The shared flow control (AGENTS.md §8): a page that drains nothing within the stalled-reader
  // bound loses its connection, whichever stream's frame waited. Each stream waits for the drain.
  if (!accepted) awaitSseDrain(outer, Buffer.byteLength(frame, "utf8"), null);
  return accepted;
}

/** The stream ended; `status` names a refusal the handler answered instead of streaming. */
function muxEndFrame(key: string, refusal?: { status: number; code?: string }): string {
  return `event: mux-end\ndata: ${JSON.stringify({ key, ...refusal })}\n\n`;
}

/**
 * The response one multiplexed stream's handler writes to. It forwards every write as a `mux`
 * frame on the page's connection and reports that connection's flow control as its own, so each
 * handler keeps its own drain wait and stalled-reader bound. It closes when its handler ends or
 * destroys it, or when the page's connection closes.
 */
export class MultiplexedStreamResponse extends EventEmitter {
  public statusCode = 200;
  public headersSent = false;
  public writableEnded = false;
  public writableFinished = false;
  public writableNeedDrain = false;
  public destroyed = false;
  private readonly headers = new Map<string, number | string | readonly string[]>();

  public constructor(
    private readonly outer: ServerResponse,
    private readonly key: string,
    private readonly correlationId: string | undefined,
    private admitting = false,
  ) {
    super();
    // Each stream's own closing line joins the page's request, as its own route's did.
    if (correlationId !== undefined) this.setHeader(CORRELATION_RESPONSE_HEADER, correlationId);
  }

  public writeHead(status: number, headers?: Record<string, string>): this {
    this.statusCode = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers ?? {})) this.setHeader(name, value);
    return this;
  }

  public setHeader(name: string, value: number | string | readonly string[]): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }

  public getHeader(name: string): number | string | readonly string[] | undefined {
    return this.headers.get(name.toLowerCase());
  }

  public flushHeaders(): void {
    this.headersSent = true;
  }

  public write(chunk: unknown): boolean {
    if (this.writableEnded || this.destroyed || !this.forwardable()) return false;
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString();
    const accepted = writeOuter(this.outer, muxFrame(this.key, text), this.correlationId);
    if (!accepted) this.writableNeedDrain = true;
    return accepted;
  }

  /** The page's connection drained: a write that waited for it may go on. */
  public outerDrained(): void {
    if (!this.writableNeedDrain) return;
    this.writableNeedDrain = false;
    if (!this.destroyed) this.emit("drain");
  }

  public end(chunk?: unknown): this {
    if (this.writableEnded || this.destroyed) return this;
    if (chunk !== undefined && chunk !== null) this.write(chunk);
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit("finish");
    this.finish();
    return this;
  }

  public destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.finish();
    return this;
  }

  /** While admission is pending, retain the terminal frame so a late refusal can name its outcome. */
  public admitted(): void {
    this.admitting = false;
    if (this.finished) this.publishEnd();
  }

  /** This handler refused. Its terminal frame names the refusal even if the inner stream ended. */
  public abandon(result: { status: number; code?: string }): void {
    this.destroyed = true;
    this.finish();
    this.publishEnd(result);
  }

  /** The page's connection closed: the stream ends with it, as a dropped connection ends it. */
  public closeWithConnection(): void {
    this.destroyed = true;
    this.finish();
    this.publishEnd();
  }

  public muxEnded(): boolean {
    return this.terminalPublished;
  }

  private forwardable(): boolean {
    return !this.outer.destroyed && !this.outer.writableEnded;
  }

  private finished = false;
  private terminalPublished = false;

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.emit("close");
    if (!this.admitting) this.publishEnd();
  }

  private publishEnd(result?: { status: number; code?: string }): void {
    if (this.terminalPublished) return;
    this.terminalPublished = true;
    if (this.forwardable())
      writeOuter(this.outer, muxEndFrame(this.key, result), this.correlationId);
    this.emit("mux-end");
  }
}

/** The request one multiplexed stream's handler reads: the page's own, narrowed to that stream. */
function streamRequest(
  outer: IncomingMessage,
  stream: WorkbenchStreamRequest,
): IncomingMessage & EventEmitter {
  const headers: IncomingHttpHeaders = Object.fromEntries(
    Object.entries(outer.headers).filter(
      ([name]) => name !== "last-event-id" && name !== WORKBENCH_SLOT_HEADER,
    ),
  );
  if (stream.kind === "run" && stream.cursor !== undefined)
    headers["last-event-id"] = stream.cursor;
  if (stream.kind === "activity") headers[WORKBENCH_SLOT_HEADER] = String(stream.slot);
  const request = Object.assign(new EventEmitter(), {
    headers,
    method: "GET",
    // The stream's own query is its key; the page's query reaches no stream's handler.
    url: WORKBENCH_STREAM_MULTIPLEX_PATH,
    socket: outer.socket,
  });
  return request as unknown as IncomingMessage & EventEmitter;
}

function refusal(result: RouteResult): { status: number; code?: string } {
  const body = result.body as { readonly error?: { readonly code?: unknown } } | undefined;
  const code = body?.error?.code;
  return typeof code === "string" ? { status: result.status, code } : { status: result.status };
}

/** One stream being served: its double request and response. */
interface OpenStream {
  readonly req: IncomingMessage & EventEmitter;
  readonly res: MultiplexedStreamResponse;
}

interface StreamCounts {
  run: number;
  activity: number;
  refused: number;
}

function openOne(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  stream: WorkbenchStreamRequest,
  counts: StreamCounts,
  open: OpenStream[],
): Promise<void> | undefined {
  const req = streamRequest(ctx.req, stream);
  const res = new MultiplexedStreamResponse(ctx.res, stream.key, ctx.correlationId, true);
  const graph = depsRoot(deps);
  const selected =
    stream.kind === "run"
      ? { kind: "selected" as const, deps: graph }
      : selectWorkbenchRequest(graph, req);
  if (selected.kind === "unavailable") {
    refuseWorkbenchStream(ctx, stream, selected.reason, counts);
    return undefined;
  }
  const inner: RouteContext = {
    req,
    res: res as unknown as ServerResponse,
    params: stream.kind === "run" ? { runId: stream.runId } : {},
    url: new URL(WORKBENCH_STREAM_MULTIPLEX_PATH, ctx.url.origin),
    correlationId: ctx.correlationId,
  };
  open.push({ req, res });
  return serveOne(ctx, inner, stream, selected.deps).then((outcome) => {
    if (outcome === STREAMING) {
      counts[stream.kind] += 1;
      res.admitted();
      return;
    }
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    counts.refused += 1;
    res.abandon(refusal(outcome));
    req.emit("aborted");
  });
}

function refuseWorkbenchStream(
  ctx: RouteContext,
  stream: WorkbenchStreamRequest,
  reason: Parameters<typeof logWorkbenchSlotRefused>[0],
  counts: StreamCounts,
): void {
  counts.refused += 1;
  logWorkbenchSlotRefused(reason, ctx.correlationId);
  const frame = muxEndFrame(stream.key, { status: 409, code: "WORKBENCH_SLOT_UNAVAILABLE" });
  writeOuter(ctx.res, frame, ctx.correlationId);
}

// Codex review of #4681: a stream whose handler throws while it opens ends alone, with a redacted
// diagnostic and a 500 refusal; its siblings on the same connection go on.
async function serveOne(
  ctx: RouteContext,
  inner: RouteContext,
  stream: WorkbenchStreamRequest,
  deps: UiHandlerDeps,
): Promise<HandlerOutcome> {
  try {
    return await (stream.kind === "run"
      ? handleCodingRuntimeEvents(inner, deps)
      : handleCodingAppSessionChannelStream(inner, deps));
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: correlationIdOrUnknown(ctx.correlationId),
        operation: "coding-workbench.stream-multiplex",
        source: "workbench-stream-multiplex",
        error,
        redact: (): string => "[REDACTED]",
      }),
    );
    return STREAM_FAILED;
  }
}

const STREAM_FAILED: RouteResult = {
  status: 500,
  body: { error: { code: "WORKBENCH_STREAM_FAILED" } },
};

const WORKBENCH_STREAM_MULTIPLEX_OPENED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-workbench.stream-multiplex.opened",
  owner: "keiko-server",
  category: "process",
  emitter: "workbench-stream-multiplex.logStreamMultiplexOpened",
  fields: {
    runStreams: { type: "integer", dataClass: "count", required: true },
    activityStreams: { type: "integer", dataClass: "count", required: true },
    refusedStreams: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-workbench-stream-multiplex"],
  proofIds: ["coding-workbench.stream-multiplex.opened.line"],
  releaseImpact: "patch",
});

/** One body-free line per page connection: how many streams it carries and how many were refused. */
function logStreamMultiplexOpened(counts: StreamCounts, correlationId: string | undefined): void {
  getServerLogger().info(
    activityLogEvent(
      WORKBENCH_STREAM_MULTIPLEX_OPENED,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        runStreams: counts.run,
        activityStreams: counts.activity,
        refusedStreams: counts.refused,
        completeness: counts.refused === 0 ? "complete" : "partial",
        loss: "none",
      },
    ),
  );
}

/**
 * GET /api/coding-workbench/streams?stream=run:<runId>[@<cursor>]&stream=activity:<slot> -- every
 * Workbench stream of one page on one connection. Each stream is served by its own handler for the
 * Workbench it belongs to (a run's owner, an activity stream's slot); a stream that handler refuses
 * ends at once with its status, and the others go on.
 */
export function handleWorkbenchStreamMultiplex(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): HandlerOutcome {
  const streams = parseWorkbenchStreamRequests(ctx.url);
  if (streams === undefined) {
    return {
      status: 400,
      body: {
        error: {
          code: "WORKBENCH_STREAMS_INVALID",
          message: "The requested Workbench streams could not be read.",
          ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
        },
      },
    };
  }
  if (!openSseResponse(ctx.res, { correlationId: ctx.correlationId })) return STREAMING;
  const counts: StreamCounts = { run: 0, activity: 0, refused: 0 };
  const open: OpenStream[] = [];
  const opening: Promise<void>[] = [];
  // Installed before any stream opens, so a connection that closes while they open still releases
  // every stream already subscribed.
  ctx.res.on("drain", () => {
    for (const { res } of open) res.outerDrained();
  });
  ctx.res.once("close", () => {
    // The response closes first, so each stream still open records a dropped connection, not a
    // completion; a stream that already ended (the connection then ends itself) is left as it ended.
    for (const { req, res } of open) {
      if (res.destroyed || res.writableEnded) continue;
      res.closeWithConnection();
      req.emit("aborted");
    }
  });
  for (const stream of streams) {
    const pending = openOne(ctx, deps, stream, counts, open);
    if (pending !== undefined) opening.push(pending);
  }
  void Promise.allSettled(opening).then(() => {
    logStreamMultiplexOpened(counts, ctx.correlationId);
  });
  endWhenEveryStreamEnded(ctx.res, open, startSseHeartbeat(ctx.res));
  return STREAMING;
}

/**
 * A connection whose every stream has ended (refused at once, or ended by its handler since) has
 * nothing left to carry: it ends, instead of holding the browser's connection with heartbeats.
 */
function endWhenEveryStreamEnded(
  outer: ServerResponse,
  open: readonly OpenStream[],
  stopHeartbeat: () => void,
): void {
  let live = open.filter(({ res }) => !res.muxEnded()).length;
  const endIfIdle = (): void => {
    if (live > 0) return;
    stopHeartbeat();
    if (!outer.destroyed && !outer.writableEnded) outer.end();
  };
  for (const { res } of open) {
    if (res.muxEnded()) continue;
    res.once("mux-end", () => {
      live -= 1;
      endIfIdle();
    });
  }
  endIfIdle();
}
