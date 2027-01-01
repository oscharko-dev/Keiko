"use client";

// One connection for every Chat turn of the page (issue 4931). A browser keeps six HTTP/1.1
// connections per origin, and a turn used to hold one of them for as long as its model worked, so
// five parallel Chats left the page's other requests waiting. The page opens one stream
// (`GET /api/desktop/chat/turns`) while turns run, sends each turn as a short request that names
// it, and rebuilds the turn's response from the stream's frames. A turn's caller sees what it saw
// before: a fetch Response with the route's status, correlation and body, and an AbortError when
// it cancels.
//
// Nothing is replayed. A turn goes directly, on a connection of its own, only while it provably
// has not started: no page could be opened, or the server refused to carry it.
//
// Loaded with the first turn, never with the first page (`check:editor-bundle-size`).

import {
  CHAT_TURN_CARRIED,
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_NOT_CARRIED,
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { buildBffHeaders, CORRELATION_HEADER, newClientCorrelationId } from "./bff-correlation";
import { admitDirectBrowserStreamAsync } from "./browser-stream-capacity";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { bffFailure } from "./api";
import { turnConnectionObserver } from "./chat-turn-connection";
import { sessionRead } from "./inflight-reads";
import { bffRequestErrorKind } from "./http";
import { takeSseFrames } from "./workbench-stream-multiplexer";

/**
 * The server writes a heartbeat every 15 s. Four checks in a row without a byte mean a dead
 * connection. Checks are counted, not elapsed time: a computer that slept through several
 * heartbeats finds its connection alive and must not end its turns on waking.
 */
const LIVENESS_CHECK_MS = 15_000;
const SILENT_CHECKS_MAX = 4;
/** A buffered turn goes directly when the page's connection is not ready by then. */
const BUFFERED_CONNECTION_WAIT_MS = 5_000;
/** A reader that got its terminal event leaves the server this long to end the turn itself. */
const SETTLE_MS = 1_000;
/** Pauses before the server is asked again to end a turn nobody reads. */
const LEAVE_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 3_000];
const FRAME_END = /\r?\n\r?\n/u;
/** Statuses a Response must not carry a body with. */
const BODILESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

type WaitingListener = (waiting: boolean) => void;

interface TurnFrame {
  readonly key: string;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly text?: string;
  /** On the last frame: the server destroyed the response before its route finished it. */
  readonly cut?: boolean;
}

function abortReason(signal: AbortSignal | null | undefined): unknown {
  return signal?.reason ?? new DOMException("The request was aborted.", "AbortError");
}

function connectionLost(): TypeError {
  // What fetch itself reports for a connection that drops.
  return new TypeError("network error");
}

function readTurnFrame(data: string): TurnFrame | undefined {
  try {
    const value = JSON.parse(data) as Partial<TurnFrame> | null;
    if (typeof value?.key === "string") return value as TurnFrame;
    reportClientDiagnostic("[keiko] chat page stream frame names no turn; dropped", {
      errorKind: "unavailable",
    });
  } catch (error) {
    reportClientDiagnostic("[keiko] chat page stream frame was not readable; dropped", {
      errorKind: "unavailable",
      errorEvidence: clientErrorEvidence(error),
    });
  }
  return undefined;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

/** A turn can end before its caller awaits the response: the rejection is then still handled. */
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((onValue, onError) => {
    resolve = onValue;
    reject = onError;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/** One carried turn: the Response its caller awaits, built from the page's frames. */
class CarriedTurn {
  private readonly answered = deferred<Response>();
  public readonly response: Promise<Response> = this.answered.promise;
  private readonly encoder = new TextEncoder();
  private body: ReadableStreamDefaultController<Uint8Array> | undefined;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private over = false;
  private readonly onAbort = (): void => {
    this.fail(abortReason(this.signal));
    this.leave();
  };

  public constructor(
    private readonly signal: AbortSignal | undefined,
    /** Forgets the turn; `left` when the server still runs it and must hear that nobody reads. */
    private readonly finished: (left: boolean) => void,
  ) {
    signal?.addEventListener("abort", this.onAbort, { once: true });
  }

  public head(status: number, headers: Record<string, string>): void {
    if (this.over) return;
    if (BODILESS_STATUSES.has(status)) {
      this.answered.resolve(new Response(null, { status, headers }));
      return;
    }
    const body = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        this.body = controller;
      },
      cancel: (): void => {
        this.body = undefined;
        // A reader stops at the turn's terminal event, just before the server ends the turn.
        this.settleTimer = setTimeout(() => {
          this.leave();
        }, SETTLE_MS);
      },
    });
    this.answered.resolve(new Response(body, { status, headers }));
  }

  public text(text: string): void {
    this.body?.enqueue(this.encoder.encode(text));
  }

  /** The server ended the turn. */
  public end(): void {
    this.body?.close();
    this.body = undefined;
    this.answered.reject(connectionLost());
    this.finish(false);
  }

  /** The page's connection is gone, or the server cut this turn: its answer is not whole. */
  public drop(): void {
    this.fail(connectionLost());
    this.finish(false);
  }

  /** The turn was answered directly, or never reached the page. */
  public forget(): void {
    this.finish(false);
  }

  /** Nobody reads the turn any more. */
  public leave(): void {
    this.finish(true);
  }

  private fail(error: unknown): void {
    this.body?.error(error);
    this.body = undefined;
    this.answered.reject(error);
  }

  private finish(left: boolean): void {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.settleTimer);
    this.signal?.removeEventListener("abort", this.onAbort);
    this.finished(left);
  }
}

function deliverFrame(turn: CarriedTurn, event: string, frame: TurnFrame): void {
  if (event === "mux-head") turn.head(frame.status ?? 200, frame.headers ?? {});
  else if (event === "mux") turn.text(frame.text ?? "");
  else if (event === "mux-end") {
    if (frame.cut === true) turn.drop();
    else turn.end();
  }
}

/** The page's one Chat connection. It lives while a turn runs or is about to be sent. */
class ChatTurnPage {
  public readonly key = newClientCorrelationId();
  private readonly controller = new AbortController();
  private readonly turns = new Map<string, CarriedTurn>();
  private readonly waitingListeners = new Set<WaitingListener>();
  private waiting = false;
  private holds = 0;
  private silentChecks = 0;
  private liveness: ReturnType<typeof setInterval> | undefined;
  private releaseSlot: (() => void) | null = null;
  /** Whether the connection carries turns; `false` when it could not be opened. Declared last: it
      opens the connection, which needs every field above. */
  public readonly ready: Promise<boolean> = this.openOrClose();

  private openOrClose(): Promise<boolean> {
    return this.open().catch(() => {
      this.close();
      return false;
    });
  }

  public get closed(): boolean {
    return this.controller.signal.aborted;
  }

  /** Keeps the page open for one caller; the returned callback is idempotent. */
  public hold(onWaiting: WaitingListener | undefined): () => void {
    this.holds += 1;
    if (onWaiting !== undefined) {
      this.waitingListeners.add(onWaiting);
      if (this.waiting) onWaiting(true);
    }
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (onWaiting !== undefined) this.waitingListeners.delete(onWaiting);
      this.closeIfIdle();
    };
  }

  /** `undefined` when the page cannot carry this turn. */
  public begin(turnKey: string, signal: AbortSignal | undefined): CarriedTurn | undefined {
    if (this.closed || this.turns.has(turnKey)) return undefined;
    const turn = new CarriedTurn(signal, (left) => {
      this.turns.delete(turnKey);
      if (left && !this.closed) void leaveTurn(this.key, turnKey);
      this.closeIfIdle();
    });
    this.turns.set(turnKey, turn);
    return turn;
  }

  private closeIfIdle(): void {
    if (this.holds === 0 && this.turns.size === 0) this.close();
  }

  private close(): void {
    if (this.closed) return;
    this.controller.abort();
    clearInterval(this.liveness);
    this.releaseSlot?.();
    this.releaseSlot = null;
    const open = [...this.turns.values()];
    if (open.length > 0) {
      reportClientDiagnostic(
        `[keiko] chat page stream dropped with ${String(open.length)} open turn(s)`,
        { errorKind: "unavailable" },
      );
    }
    for (const turn of open) turn.drop();
  }

  private async open(): Promise<boolean> {
    const { signal } = this.controller;
    const correlationId = newClientCorrelationId();
    const releaseSlot = await admitDirectBrowserStreamAsync(signal, {
      correlationId,
      // The server keeps no replay of a turn, so its connection never yields to another stream.
      nonReplayable: true,
      onWaiting: (waiting) => {
        this.waiting = waiting;
        for (const listener of this.waitingListeners) listener(waiting);
      },
    });
    if (releaseSlot === null) return false;
    if (this.closed) {
      releaseSlot();
      return false;
    }
    this.releaseSlot = releaseSlot;
    this.liveness = setInterval(() => {
      this.silentChecks += 1;
      if (this.silentChecks >= SILENT_CHECKS_MAX) this.close();
    }, LIVENESS_CHECK_MS);
    // Only the page GET can be replayed after recovery. A turn may already have reached the server.
    const response = await sessionRead(CHAT_TURN_PAGE_PATH, {
      cache: "no-store",
      headers: {
        Accept: "text/event-stream",
        [CORRELATION_HEADER]: correlationId,
        [CHAT_TURN_PAGE_HEADER]: this.key,
      },
      signal,
    });
    if (!carriesTurns(response)) {
      reportClientDiagnostic(
        `[keiko] chat page stream was refused (${String(response.status)}); turns go directly`,
        { correlationId, errorKind: "unavailable" },
      );
      this.close();
      return false;
    }
    void this.read(response.body).then(
      () => {
        this.close();
      },
      () => {
        this.close();
      },
    );
    return true;
  }

  private async read(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    // A large buffered answer is one frame in many chunks: they are joined once, at its end.
    let pieces: string[] = [];
    // A frame's end can be split over several chunks; three characters are the most it can lack.
    let tail = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      this.silentChecks = 0;
      const text = decoder.decode(chunk.value, { stream: true });
      const boundary = `${tail}${text}`;
      tail = boundary.slice(-3);
      pieces.push(text);
      if (!FRAME_END.test(boundary)) continue;
      const taken = takeSseFrames(pieces.join(""));
      pieces = [taken.rest];
      for (const { event, data } of taken.frames) this.dispatch(event, data);
    }
  }

  private dispatch(event: string, data: string): void {
    const frame = readTurnFrame(data);
    const turn = frame === undefined ? undefined : this.turns.get(frame.key);
    if (frame === undefined || turn === undefined) return;
    deliverFrame(turn, event, frame);
  }
}

function carriesTurns(
  response: Response,
): response is Response & { readonly body: ReadableStream<Uint8Array> } {
  return (
    response.ok &&
    response.body !== null &&
    (response.headers.get("content-type") ?? "").includes("text/event-stream")
  );
}

// `left: false` right after a cancelled send can mean that the turn is only just arriving, so the
// server is asked again; a turn that ended answers `false` every time.
async function leaveTurn(pageKey: string, turn: string): Promise<void> {
  const init = { method: "POST", body: JSON.stringify({ turn }) };
  for (const delayMs of LEAVE_RETRY_DELAYS_MS) {
    if (await leftTurn(pageKey, init, false)) return; // NOSONAR typescript:S9382 -- one attempt at a time
    await new Promise((resolve) => setTimeout(resolve, delayMs)); // NOSONAR typescript:S9382 -- each retry waits for the previous answer
  }
  await leftTurn(pageKey, init, true);
}

async function leftTurn(pageKey: string, init: RequestInit, last: boolean): Promise<boolean> {
  const correlationId = newClientCorrelationId();
  try {
    const response = await fetch(CHAT_TURN_PAGE_LEAVE_PATH, {
      ...init,
      keepalive: true,
      headers: {
        ...buildBffHeaders(init, correlationId),
        [CHAT_TURN_PAGE_HEADER]: pageKey,
      },
    });
    if (!response.ok) throw await bffFailure(response, "POST", CHAT_TURN_PAGE_LEAVE_PATH);
    const value = (await response.json()) as { readonly left?: unknown };
    return value.left === true;
  } catch (error) {
    if (last) {
      reportClientDiagnostic("[keiko] a cancelled chat turn could not be left", {
        correlationId,
        errorKind: bffRequestErrorKind(error),
        errorEvidence: clientErrorEvidence(error),
      });
    }
    return false;
  }
}

let currentPage: ChatTurnPage | undefined;

function holdPage(onWaiting?: WaitingListener): {
  readonly page: ChatTurnPage;
  readonly release: () => void;
} {
  if (currentPage === undefined || currentPage.closed) currentPage = new ChatTurnPage();
  return { page: currentPage, release: currentPage.hold(onWaiting) };
}

/** The turn's response, or `undefined` when it provably did not start and may go directly. */
async function carry(
  page: ChatTurnPage,
  url: string,
  init: RequestInit,
): Promise<Response | undefined> {
  const headers = new Headers(init.headers);
  const turnKey = headers.get(CORRELATION_HEADER) ?? newClientCorrelationId();
  headers.set(CORRELATION_HEADER, turnKey);
  headers.set(CHAT_TURN_PAGE_HEADER, page.key);
  const turn = page.begin(turnKey, init.signal ?? undefined);
  if (turn === undefined) return undefined;
  let answer: Response;
  try {
    answer = await fetch(url, { ...init, headers: Object.fromEntries(headers.entries()) });
  } catch (error) {
    // The request may have reached the server before it failed or was cancelled.
    turn.leave();
    throw error;
  }
  const carried = answer.headers.get(CHAT_TURN_CARRIED_HEADER);
  if (carried === CHAT_TURN_CARRIED) return turn.response;
  turn.forget();
  return carried === CHAT_TURN_NOT_CARRIED ? undefined : answer;
}

type SendTurn<T> = (url: string, init: RequestInit) => Promise<T>;

/** How one streamed turn reaches the server. `release` gives its connection back. */
export interface ChatTurnLane {
  /** `undefined` when the page cannot carry the turn; it did not start and may go directly. */
  readonly send: SendTurn<Response | undefined>;
  /** Waits for a connection slot of the turn's own; `null` when the signal aborted first. */
  readonly direct: () => Promise<SendTurn<Response> | null>;
  readonly release: () => void;
}

/**
 * The lane of one streamed turn: the page's connection, or a slot of its own when no page can be
 * opened. `null` when the signal aborted first; the turn then provably did not start.
 */
export async function openChatTurnLane(
  signal: AbortSignal,
  options: { readonly correlationId: string; readonly onWaiting: WaitingListener },
): Promise<ChatTurnLane | null> {
  const { page, release } = holdPage(options.onWaiting);
  const ready = await untilAborted(page.ready, signal);
  if (ready === true) return pageLane(page, release, signal, options);
  release();
  return ready === undefined ? null : ownLane(signal, options);
}

type LaneOptions = Parameters<typeof openChatTurnLane>[1];

const sendDirectly: SendTurn<Response> = (url, init) => fetch(url, init);

async function ownLane(signal: AbortSignal, options: LaneOptions): Promise<ChatTurnLane | null> {
  // Like the page, a turn on a connection of its own has no replay on the server.
  const release = await admitDirectBrowserStreamAsync(signal, { ...options, nonReplayable: true });
  return release === null
    ? null
    : { send: sendDirectly, direct: () => Promise.resolve(sendDirectly), release };
}

/** The page's lane. A turn the page cannot carry takes a slot of its own like any other stream. */
function pageLane(
  page: ChatTurnPage,
  leavePage: () => void,
  signal: AbortSignal,
  options: LaneOptions,
): ChatTurnLane {
  let release = leavePage;
  let released = false;
  return {
    send: (url, init) => carry(page, url, init),
    direct: async (): Promise<SendTurn<Response> | null> => {
      leavePage();
      const own = await ownLane(signal, options);
      if (own === null) return null;
      release = own.release;
      if (released) release();
      return sendDirectly;
    },
    release: (): void => {
      released = true;
      release();
    },
  };
}

/** Sends one buffered turn over the page's connection, or directly when none is ready soon. */
export async function sendChatTurn(url: string, init: RequestInit): Promise<Response> {
  const publish = turnConnectionObserver(init.signal);
  const { page, release } = holdPage();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const impatient = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, BUFFERED_CONNECTION_WAIT_MS);
  });
  try {
    publish?.(true);
    const ready = await untilAborted(Promise.race([page.ready, impatient]), init.signal).finally(
      () => publish?.(false),
    );
    if (ready === undefined) throw abortReason(init.signal);
    const carried = ready === true ? await carry(page, url, init) : undefined;
    if (carried !== undefined) return carried;
    // A turn on a connection of its own keeps no page open beside it.
    release();
    return await fetch(url, init);
  } finally {
    clearTimeout(timer);
    release();
  }
}

function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | null | undefined,
): Promise<T | undefined> {
  if (signal === null || signal === undefined) return work;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const aborted = (): void => {
      resolve(undefined);
    };
    signal.addEventListener("abort", aborted, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", aborted);
    });
  });
}
