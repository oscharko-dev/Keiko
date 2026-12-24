// One page connection that carries many streams (`GET /api/coding-workbench/streams`, `GET
// /api/desktop/chat/turns`): each stream's route runs unchanged against this response double, and
// every chunk it writes is forwarded as one `mux` frame naming the stream it belongs to. A leaf
// module: the routes that build on it are registered in the route table it must not import.
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { CORRELATION_RESPONSE_HEADER } from "./correlation.js";
import { awaitSseDrain, endSseStreamIfAuthorityEnded, recordSseStreamFrame } from "./sse-write.js";

/** One `mux` frame: the stream's key and the exact text its handler wrote, as one JSON line. */
function muxFrame(key: string, text: string): string {
  return `event: mux\ndata: ${JSON.stringify({ key, text })}\n\n`;
}

/** Writes one frame on the page's connection, counted on that connection's own stream line. */
export function writeOuter(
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

interface StreamEndDetails {
  /** A refusal the handler answered instead of streaming. */
  readonly status?: number;
  readonly code?: string;
  /** The response was destroyed before its handler finished it. */
  readonly cut?: true;
}

/** The stream ended, with what its reader must know about how. */
export function muxEndFrame(key: string, details?: StreamEndDetails): string {
  return `event: mux-end\ndata: ${JSON.stringify({ key, ...details })}\n\n`;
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
    protected readonly outer: ServerResponse,
    protected readonly key: string,
    protected readonly correlationId: string | undefined,
    private admitting = false,
  ) {
    super();
    // Each stream's own closing line joins the page's request, as its own route's did.
    if (correlationId !== undefined) this.setHeader(CORRELATION_RESPONSE_HEADER, correlationId);
  }

  /** The page's own queue: a handler that sizes its chunks by it keeps doing so. */
  public get writableHighWaterMark(): number {
    return this.outer.writableHighWaterMark;
  }

  public get writableLength(): number {
    return this.outer.writableLength;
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

  /** What the terminal frame adds when the handler did not refuse. */
  protected endDetails(): StreamEndDetails | undefined {
    return undefined;
  }

  private publishEnd(result: StreamEndDetails | undefined = this.endDetails()): void {
    if (this.terminalPublished) return;
    this.terminalPublished = true;
    if (this.forwardable())
      writeOuter(this.outer, muxEndFrame(this.key, result), this.correlationId);
    this.emit("mux-end");
  }
}
