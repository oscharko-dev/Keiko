"use client";

// Parallel Coding Workbenches (owner decision 2026-12-12): a browser keeps at most six HTTP/1.1
// connections per origin, and every open Workbench used to hold two of them while it ran (its run's
// event stream and its activity stream), so five Workbenches waited for a free connection. This
// module carries every Workbench stream of the page over ONE connection
// (`GET /api/coding-workbench/streams`). Each stream keeps the shape its reader already knows: a
// run stream is an EventSource, an activity stream is a fetch Response with a streamed body. The
// connection takes one origin-wide connection slot, reopens when the set of streams changes (a run
// stream resumes from its last cursor, an activity stream receives a fresh snapshot) and reconnects
// on a bounded backoff when it drops.

import { ApiError } from "./api-shared-primitives";
import { admitDirectBrowserStream, type DirectStreamAdmission } from "./browser-stream-capacity";
import { reportClientDiagnostic } from "./client-diagnostics";
import { CORRELATION_HEADER, newClientCorrelationId } from "./http";

export const WORKBENCH_STREAMS_PATH = "/api/coding-workbench/streams";
const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** A connection that stayed up this long starts the backoff over when it drops. */
const RECONNECT_RESET_AFTER_MS = 30_000;
/** A run stream the server ended without a refusal is asked for again after this pause. */
const RESUBSCRIBE_DELAY_MS = 1_000;

/**
 * A page connection never buffers more than this of an unfinished frame. A frame past it is not
 * read again from a reopened connection (it would arrive the same way every time), so its streams
 * end with this refusal and their readers show the stream as unavailable.
 */
const MAX_FRAME_BUFFER_CHARS = 16 * 1024 * 1024;
const FRAME_TOO_LARGE_STATUS = 413;
const FRAME_TOO_LARGE_CODE = "WORKBENCH_STREAM_FRAME_TOO_LARGE";

/**
 * The page's connection dropped or yielded its slot while an activity stream was open. Not a
 * failure: the reader opens the stream again, and it resumes with a fresh snapshot.
 */
export class WorkbenchStreamInterruptedError extends Error {
  public constructor() {
    super("The Workbench stream connection was interrupted.");
    this.name = "WorkbenchStreamInterruptedError";
  }
}

/** How a stream ended: `refusal` when its handler answered a status instead of streaming. */
export interface WorkbenchStreamEnd {
  readonly refusal?: { readonly status: number; readonly code?: string };
}

/** One reader of one multiplexed stream. */
export interface WorkbenchStreamSubscriber {
  /** `run:<runId>` or `activity:<slot>`. */
  readonly key: string;
  /** A run stream's latest cursor, sent when the connection (re)opens. */
  readonly cursor: () => string | undefined;
  readonly deliver: (text: string) => void;
  readonly end: (end: WorkbenchStreamEnd) => void;
  /** The connection dropped and is being reopened. */
  readonly reconnecting: () => void;
}

type WaitingListener = (waiting: boolean, heldElsewhere: boolean) => void;

interface MuxFrame {
  readonly event: string;
  readonly data: string;
}

/** Splits SSE text into complete frames; the unfinished rest stays in the returned buffer. */
export function takeSseFrames(buffer: string): {
  readonly frames: readonly MuxFrame[];
  readonly rest: string;
} {
  const blocks = buffer.replaceAll("\r\n", "\n").split("\n\n");
  const rest = blocks.pop() ?? "";
  const frames: MuxFrame[] = [];
  for (const block of blocks) {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (data.length > 0) frames.push({ event, data: data.join("\n") });
  }
  return { frames, rest };
}

function streamsUrl(keys: readonly string[], cursors: ReadonlyMap<string, string>): string {
  const query = new URLSearchParams();
  for (const key of keys) {
    const cursor = cursors.get(key);
    query.append("stream", cursor === undefined ? key : `${key}@${cursor}`);
  }
  return `${WORKBENCH_STREAMS_PATH}?${query.toString()}`;
}

interface MuxPayload {
  readonly key: string;
  readonly text?: string;
  readonly status?: number;
  readonly code?: string;
}

function parsePayload(data: string): MuxPayload | undefined {
  try {
    const value = JSON.parse(data) as Partial<MuxPayload> | null;
    return typeof value?.key === "string" ? (value as MuxPayload) : undefined;
  } catch {
    // The server writes every frame as JSON; an unreadable one is dropped and named, never guessed.
    reportClientDiagnostic("[keiko] workbench stream frame was not readable; dropped", {
      errorKind: "unavailable",
    });
    return undefined;
  }
}

function refusalOf(payload: MuxPayload): WorkbenchStreamEnd {
  if (typeof payload.status !== "number") return {};
  return {
    refusal: {
      status: payload.status,
      ...(typeof payload.code === "string" ? { code: payload.code } : {}),
    },
  };
}

/** The error code a refused connection names (a lost browser session keeps its own code). */
async function refusalCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { readonly error?: { readonly code?: unknown } };
    return typeof body.error?.code === "string" ? body.error.code : undefined;
  } catch {
    // A refusal without a readable body is still a refusal; its status says enough.
    reportClientDiagnostic("[keiko] workbench stream refusal carried no readable code", {
      errorKind: "unavailable",
    });
    return undefined;
  }
}

/** How a connection ended: refused, finished with every stream ended, or dropped. */
type ConnectionEnd = "refused" | "finished" | "dropped";

interface Connection {
  readonly controller: AbortController;
  readonly openedAt: number;
  /** The streams this connection still carries; a stream the server ended leaves it. */
  readonly keys: Set<string>;
}

/** The page's one Workbench stream connection. */
export class WorkbenchStreamMultiplexer {
  private readonly subscribers = new Map<string, Set<WorkbenchStreamSubscriber>>();
  private readonly waitingListeners = new Set<WaitingListener>();
  private connection: Connection | undefined;
  private admission: DirectStreamAdmission | undefined;
  private admitted = false;
  private reconcileQueued = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private readonly resubscribes = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | undefined; attempt: number }
  >();

  public constructor(private readonly fetchImpl: typeof fetch = (...args) => fetch(...args)) {}

  /** Adds a reader; the returned callback removes it. */
  public subscribe(subscriber: WorkbenchStreamSubscriber): () => void {
    const readers = this.subscribers.get(subscriber.key) ?? new Set();
    readers.add(subscriber);
    this.subscribers.set(subscriber.key, readers);
    // A reader that joins a stream already open asks for it again from its own cursor.
    if (this.connection?.keys.has(subscriber.key) === true) this.closeConnection();
    this.queueReconcile();
    return (): void => {
      if (!readers.delete(subscriber)) return;
      if (readers.size === 0) {
        this.subscribers.delete(subscriber.key);
        const resubscribe = this.resubscribes.get(subscriber.key);
        if (resubscribe?.timer !== undefined) clearTimeout(resubscribe.timer);
        this.resubscribes.delete(subscriber.key);
      }
      this.queueReconcile();
    };
  }

  /** Whether the connection waits for a free browser connection; called again when that changes. */
  public subscribeWaiting(listener: WaitingListener): () => void {
    this.waitingListeners.add(listener);
    return (): void => {
      this.waitingListeners.delete(listener);
    };
  }

  /**
   * A stream the server ended asks for itself again, after a pause, as an EventSource would. The
   * pause doubles while the stream keeps ending without a frame, so it never reopens in a loop.
   */
  public resubscribeLater(key: string): void {
    const state = this.resubscribes.get(key) ?? { timer: undefined, attempt: 0 };
    this.resubscribes.set(key, state);
    if (state.timer !== undefined) return;
    const delay = Math.min(RECONNECT_MAX_MS, RESUBSCRIBE_DELAY_MS * 2 ** state.attempt);
    state.attempt += 1;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (this.subscribers.has(key) && this.connection?.keys.has(key) !== true) {
        this.closeConnection();
        this.queueReconcile();
      }
    }, delay);
  }

  private queueReconcile(): void {
    if (this.reconcileQueued) return;
    this.reconcileQueued = true;
    queueMicrotask(() => {
      this.reconcileQueued = false;
      this.reconcile();
    });
  }

  private reconcile(): void {
    if (this.subscribers.size === 0) {
      this.closeConnection();
      this.releaseAdmission();
      return;
    }
    if (this.admission === undefined) {
      this.requestAdmission();
      return;
    }
    if (!this.admitted || this.retryTimer !== undefined) return;
    if (this.connection !== undefined && this.sameKeys(this.connection.keys)) return;
    this.closeConnection();
    this.openConnection();
  }

  private sameKeys(keys: ReadonlySet<string>): boolean {
    return (
      keys.size === this.subscribers.size && [...keys].every((key) => this.subscribers.has(key))
    );
  }

  private requestAdmission(): void {
    this.admission = admitDirectBrowserStream(
      () => {
        this.admitted = true;
        // Without Web Locks the admission is granted synchronously, before `this.admission` is
        // assigned; reconciling inline would request a second admission for the same connection.
        this.queueReconcile();
      },
      {
        replayRank: 2,
        onYield: () => {
          this.admitted = false;
          this.closeConnection();
          this.notifyReconnecting();
        },
        onWaiting: (waiting, elsewhere) => {
          for (const listener of this.waitingListeners) listener(waiting, elsewhere === true);
        },
      },
    );
  }

  private releaseAdmission(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.attempt = 0;
    this.admitted = false;
    this.admission?.release();
    this.admission = undefined;
  }

  private closeConnection(): void {
    this.connection?.controller.abort();
    this.connection = undefined;
  }

  // A stream resumes after a cursor only when every reader of it stands at that cursor; readers
  // that disagree read it from its start, so none misses an event (duplicates are dropped by cursor).
  private cursors(keys: readonly string[]): Map<string, string> {
    const cursors = new Map<string, string>();
    for (const key of keys) {
      const positions = new Set([...(this.subscribers.get(key) ?? [])].map((r) => r.cursor()));
      const [cursor] = positions;
      if (positions.size === 1 && cursor !== undefined) cursors.set(key, cursor);
    }
    return cursors;
  }

  private openConnection(): void {
    const keys = [...this.subscribers.keys()];
    const connection: Connection = {
      controller: new AbortController(),
      openedAt: Date.now(),
      keys: new Set(keys),
    };
    this.connection = connection;
    void this.read(connection, streamsUrl(keys, this.cursors(keys))).then(
      (ended) => {
        this.connectionEnded(connection, ended);
      },
      () => {
        this.connectionEnded(connection, "dropped");
      },
    );
  }

  /** Reads the connection to its end: `refused` when the server answered a status instead. */
  private async read(connection: Connection, url: string): Promise<ConnectionEnd> {
    const response = await this.fetchImpl(url, {
      cache: "no-store",
      headers: { Accept: "text/event-stream", [CORRELATION_HEADER]: newClientCorrelationId() },
      signal: connection.controller.signal,
    });
    if (!response.ok || response.body === null) {
      this.refuseAll(connection, response.status, await refusalCode(response));
      return "refused";
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const chunk = await reader.read();
      // The server ends a connection whose streams have all ended; any other end is a drop.
      if (chunk.done) return connection.keys.size === 0 ? "finished" : "dropped";
      const taken = takeSseFrames(buffer + decoder.decode(chunk.value, { stream: true }));
      buffer = taken.rest;
      if (buffer.length > MAX_FRAME_BUFFER_CHARS) {
        this.refuseAll(connection, FRAME_TOO_LARGE_STATUS, FRAME_TOO_LARGE_CODE);
        return "refused";
      }
      for (const frame of taken.frames) this.dispatch(connection, frame);
    }
  }

  private dispatch(connection: Connection, frame: MuxFrame): void {
    if (this.connection !== connection) return;
    if (frame.event !== "mux" && frame.event !== "mux-end") return;
    const payload = parsePayload(frame.data);
    if (payload === undefined) return;
    const readers = [...(this.subscribers.get(payload.key) ?? [])];
    if (frame.event === "mux") {
      this.delivered(payload.key, readers, payload.text ?? "");
      return;
    }
    connection.keys.delete(payload.key);
    for (const reader of readers) reader.end(refusalOf(payload));
  }

  private delivered(
    key: string,
    readers: readonly WorkbenchStreamSubscriber[],
    text: string,
  ): void {
    // A stream that delivers an event again has recovered: its next end pauses only briefly once
    // more. Its open comment alone does not count, or a stream that opens and ends would loop.
    const resubscribe = this.resubscribes.get(key);
    if (resubscribe !== undefined && /^data:/mu.test(text)) resubscribe.attempt = 0;
    for (const reader of readers) reader.deliver(text);
  }

  private refuseAll(connection: Connection, status: number, code: string | undefined): void {
    if (this.connection !== connection) return;
    reportClientDiagnostic(`[keiko] workbench stream connection was refused (${String(status)})`, {
      errorKind: "unavailable",
    });
    for (const key of connection.keys) {
      for (const reader of new Set(this.subscribers.get(key))) {
        reader.end({ refusal: { status, ...(code === undefined ? {} : { code }) } });
      }
    }
  }

  private connectionEnded(connection: Connection, ended: ConnectionEnd): void {
    // However it ended (an oversized frame, a refusal, a server close), its socket is given up.
    connection.controller.abort();
    if (this.connection !== connection) return;
    this.connection = undefined;
    // A finished connection is not reopened here: each stream that ended asks for itself again
    // (resubscribeLater) or has left, and a new reader opens a connection of its own.
    if (ended !== "dropped") return;
    reportClientDiagnostic("[keiko] workbench stream connection dropped; reconnecting", {
      errorKind: "unavailable",
    });
    this.notifyReconnecting();
    // A server that answers and closes at once must not be asked again every second.
    if (Date.now() - connection.openedAt >= RECONNECT_RESET_AFTER_MS) this.attempt = 0;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * 2 ** this.attempt);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.reconcile();
    }, delay);
  }

  private notifyReconnecting(): void {
    for (const readers of this.subscribers.values()) {
      for (const reader of readers) reader.reconnecting();
    }
  }
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

/**
 * One run's event stream as the EventSource its reader already handles, carried by the page's
 * connection: it opens with its first frame, reports a dropped connection as a reconnect, a
 * refused stream as a closed source, and a stream the server ended as a reconnect from its cursor.
 */
class MultiplexedRunEventSource extends EventTarget {
  public readyState: number = CONNECTING;
  public onopen: ((event: Event) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public readonly withCredentials = false;
  private buffer = "";
  private lastEventId: string | undefined;
  private readonly unsubscribe: () => void;

  public constructor(
    private readonly multiplexer: WorkbenchStreamMultiplexer,
    public readonly url: string,
    private readonly key: string,
    cursor: string | undefined,
  ) {
    super();
    this.lastEventId = cursor;
    this.unsubscribe = multiplexer.subscribe({
      key,
      cursor: () => this.lastEventId,
      deliver: (text) => {
        this.deliver(text);
      },
      end: (end) => {
        this.ended(end);
      },
      reconnecting: () => {
        this.fail(CONNECTING);
      },
    });
  }

  public close(): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.unsubscribe();
  }

  private deliver(text: string): void {
    if (this.readyState === CLOSED) return;
    if (this.readyState === CONNECTING) {
      this.readyState = OPEN;
      this.onopen?.(new Event("open"));
    }
    const blocks = (this.buffer + text).replaceAll("\r\n", "\n").split("\n\n");
    this.buffer = blocks.pop() ?? "";
    for (const block of blocks) this.dispatchBlock(block);
  }

  private dispatchBlock(block: string): void {
    let type = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) this.lastEventId = line.slice(3).trim();
      else if (line.startsWith("event:")) type = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (data.length === 0 || this.readyState === CLOSED) return;
    const event = new MessageEvent(type, {
      data: data.join("\n"),
      lastEventId: this.lastEventId ?? "",
    });
    if (type === "message") this.onmessage?.(event);
    this.dispatchEvent(event);
  }

  private ended(end: WorkbenchStreamEnd): void {
    if (this.readyState === CLOSED) return;
    this.buffer = "";
    if (end.refusal !== undefined) {
      this.fail(CLOSED);
      this.unsubscribe();
      return;
    }
    this.fail(CONNECTING);
    this.multiplexer.resubscribeLater(this.key);
  }

  private fail(state: number): void {
    if (this.readyState === CLOSED) return;
    // A frame cut off by the drop is never completed by the reopened stream.
    this.buffer = "";
    this.readyState = state;
    this.onerror?.(new Event("error"));
  }
}

/** One run's event stream on the page's connection, resuming after `cursor` when given. */
export function openMultiplexedRunEventSource(runId: string, cursor?: string): EventSource {
  const multiplexer = workbenchStreamMultiplexer();
  const key = `run:${runId}`;
  return new MultiplexedRunEventSource(
    multiplexer,
    `${WORKBENCH_STREAMS_PATH}?stream=${encodeURIComponent(key)}`,
    key,
    cursor === undefined || cursor.length === 0 ? undefined : cursor,
  ) as unknown as EventSource;
}

function refusalResponse(refusal: NonNullable<WorkbenchStreamEnd["refusal"]>): Response {
  const body = {
    error: {
      code: refusal.code ?? "WORKBENCH_STREAM_REFUSED",
      message: "The Workbench stream was refused.",
    },
  };
  return new Response(JSON.stringify(body), {
    status: refusal.status,
    headers: { "Content-Type": "application/json" },
  });
}

function refusalError(refusal: NonNullable<WorkbenchStreamEnd["refusal"]>): ApiError {
  return new ApiError(
    refusal.code ?? "WORKBENCH_STREAM_REFUSED",
    "The Workbench stream was refused.",
    refusal.status,
  );
}

function abortError(): DOMException {
  return new DOMException("The Workbench stream was aborted.", "AbortError");
}

/** One activity stream read: answers once with its first bytes or refusal, then streams its body. */
class MultiplexedActivityRead {
  private readonly encoder = new TextEncoder();
  private body: ReadableStreamDefaultController<Uint8Array> | undefined;
  private answered = false;
  private readonly stream: ReadableStream<Uint8Array>;
  private readonly unsubscribe: () => void;

  public constructor(
    workbenchSlot: number,
    private readonly resolve: (response: Response) => void,
    private readonly reject: (error: unknown) => void,
  ) {
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        this.body = controller;
      },
      cancel: (): void => {
        this.unsubscribe();
      },
    });
    this.unsubscribe = workbenchStreamMultiplexer().subscribe({
      key: `activity:${String(workbenchSlot)}`,
      cursor: () => undefined,
      deliver: (text) => {
        this.body?.enqueue(this.encoder.encode(text));
        this.answer(() => new Response(this.stream, { status: 200, headers: STREAM_HEADERS }));
      },
      end: (end) => {
        this.ended(end);
      },
      reconnecting: () => {
        this.interrupted();
      },
    });
  }

  // An open stream ends with a typed interruption, so its reader opens it again rather than
  // waiting silently past its own inactivity bound; one not yet answered simply keeps waiting.
  private interrupted(): void {
    if (!this.answered) return;
    this.unsubscribe();
    this.body?.error(new WorkbenchStreamInterruptedError());
  }

  public abort(): void {
    this.unsubscribe();
    if (this.answered) this.body?.error(abortError());
    else {
      this.answered = true;
      this.reject(abortError());
    }
  }

  // The response is built only once: a second Response over the same body would find it locked.
  private answer(response: () => Response): void {
    if (this.answered) return;
    this.answered = true;
    this.resolve(response());
  }

  private ended(end: WorkbenchStreamEnd): void {
    this.unsubscribe();
    const { refusal } = end;
    this.answer(() =>
      refusal === undefined
        ? new Response(this.stream, { status: 200, headers: STREAM_HEADERS })
        : refusalResponse(refusal),
    );
    // A stream refused after it already answered (its handler failed after its first bytes) fails
    // its body, so the reader shows the failure instead of a feed that silently stops.
    if (refusal === undefined) this.body?.close();
    else this.body?.error(refusalError(refusal));
  }
}

const STREAM_HEADERS = { "Content-Type": "text/event-stream" } as const;

/**
 * A `fetch` for one Workbench's activity stream, carried by the page's connection. It answers with
 * the stream's first bytes (or its refusal), then streams the body the server's handler wrote; the
 * body ends when the server ends that stream, and an abort removes the reader.
 */
export function multiplexedActivityFetch(workbenchSlot: number): typeof fetch {
  return (_input, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      if (signal?.aborted === true) {
        reject(abortError());
        return;
      }
      const read = new MultiplexedActivityRead(workbenchSlot, resolve, reject);
      signal?.addEventListener(
        "abort",
        () => {
          read.abort();
        },
        { once: true },
      );
    });
}

let pageMultiplexer: WorkbenchStreamMultiplexer | undefined;

/** The page's one multiplexer. */
export function workbenchStreamMultiplexer(): WorkbenchStreamMultiplexer {
  pageMultiplexer ??= new WorkbenchStreamMultiplexer();
  return pageMultiplexer;
}

export function resetWorkbenchStreamMultiplexerForTests(
  multiplexer?: WorkbenchStreamMultiplexer,
): void {
  pageMultiplexer = multiplexer;
}
