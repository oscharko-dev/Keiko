// The streamed Chat turn (Issue #152 Layer 3): its SSE reader, event dispatch and idle limit. It is
// loaded with the first streamed turn through `sendDesktopChatStream` in ./api, never with the
// first-load shell, because nothing of it is first-paint surface (the initial-page ceiling in
// scripts/editor-bundle-size.budget.json, #4681).
//
// It imports runtime values from ./api. That is no load-order-sensitive cycle: ./api reaches this
// module only through `await import(...)` inside a call, after ./api itself has been evaluated.
import {
  DESKTOP_CHAT_STREAM_EVENT_TYPES,
  type DesktopChatModelStatusState,
  type DesktopChatStreamEvent,
  type DesktopChatStreamEventType,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ApiError,
  CHAT_TURN_MODEL_HEADERS,
  bffFailure,
  combineAbortSignals,
  DESKTOP_CHAT_STREAM_IDLE_LIMIT_MS,
  StreamingUnavailableError,
  type SendDesktopChatInput,
  type SseErrorPayload,
  type StreamHandlers,
} from "./api";
import { buildBffHeaders, CORRELATION_HEADER } from "./bff-correlation";
import { ChatStreamAdmissionCancelled } from "./chat-session-error";
import { openChatTurnLane, type ChatTurnLane } from "./chat-turn-transport";

function parseSseEventName(value: string): DesktopChatStreamEventType | undefined {
  return DESKTOP_CHAT_STREAM_EVENT_TYPES.includes(value as DesktopChatStreamEventType)
    ? (value as DesktopChatStreamEventType)
    : undefined;
}

function assertNeverStreamEvent(event: never): never {
  throw new Error(`Unhandled desktop chat stream event: ${JSON.stringify(event)}`);
}

function malformedDesktopChatStreamError(): ApiError {
  return new ApiError(
    "MALFORMED_DESKTOP_CHAT_STREAM_EVENT",
    "The chat stream returned an invalid event. Retry the request.",
    502,
  );
}

function dispatchToolStreamEvent(
  candidate: Extract<
    DesktopChatStreamEvent,
    { readonly event: "tool-write-approval" | "tool-read-consent" | "tool-exchange" }
  >,
  handlers: StreamHandlers,
): void {
  switch (candidate.event) {
    case "tool-write-approval":
      handlers.onWriteApproval?.(candidate.data);
      break;
    case "tool-read-consent":
      handlers.onReadConsent?.(candidate.data);
      break;
    case "tool-exchange":
      handlers.onToolExchange?.(candidate.data);
      break;
  }
}

type DesktopChatStreamEventGuard = (value: unknown) => value is DesktopChatStreamEvent;

// The stream validation carries every governed Jira write operation an approval may name. Only a
// Chat turn needs it, so it loads with the first streamed turn instead of with the first page
// (`check:editor-bundle-size`). It loads before the request is sent.
async function loadDesktopChatStreamEventGuard(): Promise<DesktopChatStreamEventGuard> {
  const wire = await import("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire");
  return wire.isDesktopChatStreamEvent;
}

// A handler set without a model-status listener simply ignores the notice.
function notifyModelStatus(handlers: StreamHandlers, state: DesktopChatModelStatusState): void {
  if (handlers.onModelStatus !== undefined) handlers.onModelStatus(state);
}

type ModelStreamEvent = Extract<
  DesktopChatStreamEvent,
  { readonly event: "model-status" | "model-progress" }
>;

function isModelStreamEvent(event: DesktopChatStreamEvent): event is ModelStreamEvent {
  return event.event === "model-status" || event.event === "model-progress";
}

// What the gateway and the model report about the turn, beside its text.
function dispatchModelStreamEvent(candidate: ModelStreamEvent, handlers: StreamHandlers): void {
  if (candidate.event === "model-status") notifyModelStatus(handlers, candidate.data.state);
  else handlers.onModelProgress?.(candidate.data);
}

// Dispatches a parsed SSE (event, data) pair to the appropriate handler.
function dispatchSseEvent(
  eventName: DesktopChatStreamEventType | undefined,
  parsed: unknown,
  handlers: StreamHandlers,
  isStreamEvent: DesktopChatStreamEventGuard,
): void {
  const candidate = { event: eventName, data: parsed };
  if (!isStreamEvent(candidate)) throw malformedDesktopChatStreamError();
  if (isModelStreamEvent(candidate)) {
    dispatchModelStreamEvent(candidate, handlers);
    return;
  }
  switch (candidate.event) {
    case "tool-write-approval":
    case "tool-read-consent":
    case "tool-exchange":
      dispatchToolStreamEvent(candidate, handlers);
      break;
    case "token": {
      handlers.onToken(candidate.data.text);
      break;
    }
    case "done": {
      handlers.onDone(candidate.data);
      break;
    }
    case "error": {
      handlers.onError(candidate.data);
      break;
    }
    case "cancelled": {
      handlers.onCancelled();
      break;
    }
    default:
      assertNeverStreamEvent(candidate);
  }
}

// Processes one chunk of lines from the SSE stream. Returns the updated
// `pendingEvent` name (carries over across chunk boundaries).
function processSseLines(
  lines: readonly string[],
  pendingEvent: DesktopChatStreamEventType | undefined,
  handlers: StreamHandlers,
  isStreamEvent: DesktopChatStreamEventGuard,
): DesktopChatStreamEventType | undefined {
  let current = pendingEvent;
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line.startsWith("event:")) {
      current = parseSseEventName(line.slice("event:".length).trim());
    } else if (line.startsWith("data:")) {
      const dataText = line.slice("data:".length).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(dataText) as unknown;
      } catch {
        throw malformedDesktopChatStreamError();
      }
      dispatchSseEvent(current, parsed, handlers, isStreamEvent);
      current = undefined;
    } else if (line === "") {
      current = undefined;
    }
  }
  return current;
}

// The stalled turn's own request correlation, so the diagnostic joins the failed turn's timeline.
function stalledDesktopChatStreamError(correlationId: string): ApiError {
  const error = new ApiError(
    "DESKTOP_CHAT_STREAM_STALLED",
    "The connection to Keiko stopped delivering the answer. Retry the request.",
    504,
  );
  error.correlationId = correlationId;
  return error;
}

function interruptedDesktopChatStreamError(correlationId: string): ApiError {
  const error = new ApiError(
    "GATEWAY_TRANSPORT",
    "The connection to Keiko ended before the answer finished.",
    502,
  );
  error.correlationId = correlationId;
  return error;
}

// Races `work` against the idle limit. A stall rejects with the stalled-stream error and runs
// `onStall`, which closes the half-open connection so the server observes the disconnect and
// settles the turn.
async function withinIdleLimit<T>(
  work: Promise<T>,
  correlationId: string,
  onStall: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(stalledDesktopChatStreamError(correlationId));
      onStall();
    }, DESKTOP_CHAT_STREAM_IDLE_LIMIT_MS);
  });
  try {
    return await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

async function readWithinIdleLimit(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  correlationId: string,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return withinIdleLimit(reader.read(), correlationId, () => {
    void reader.cancel();
  });
}

// Starts the streaming POST and gives up when no response headers arrive within the idle limit.
// The request follows the caller's signal AND a stall controller (the same combinator every other
// read uses), so the stall path can abort the half-open request while a caller abort still
// surfaces as the fetch's own AbortError and never as a stall. The caller's signal stays wired to
// the response body after the headers arrived.
async function fetchWithinIdleLimit<T extends Response | undefined>(
  send: (url: string, init: RequestInit) => Promise<T>,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  correlationId: string,
): Promise<T> {
  const stall = new AbortController();
  const pending = send(url, { ...init, signal: combineAbortSignals(signal, stall.signal) });
  return withinIdleLimit(pending, correlationId, () => {
    stall.abort();
  });
}

// The page's connection carries the turn. One it cannot carry waits for a connection slot of its own,
// and that wait is announced like any other, never counted as a silent server.
async function startChatTurn(
  lane: ChatTurnLane,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  correlationId: string,
): Promise<Response> {
  const carried = await fetchWithinIdleLimit(lane.send, url, init, signal, correlationId);
  if (carried !== undefined) return carried;
  const send = await lane.direct();
  if (send === null) throw new ChatStreamAdmissionCancelled();
  return fetchWithinIdleLimit(send, url, init, signal, correlationId);
}

// `done`, `error` and `cancelled` end the turn. Nothing after them is read and the body is
// released, so a proxy that keeps the socket half-open after the terminal event cannot turn a
// settled turn into a late stalled-stream failure (PR #3678 review).
function terminalAwareHandlers(handlers: StreamHandlers, onTerminal: () => void): StreamHandlers {
  return {
    onToken: handlers.onToken,
    ...(handlers.onToolExchange === undefined ? {} : { onToolExchange: handlers.onToolExchange }),
    ...(handlers.onReadConsent === undefined ? {} : { onReadConsent: handlers.onReadConsent }),
    ...(handlers.onWriteApproval === undefined
      ? {}
      : { onWriteApproval: handlers.onWriteApproval }),
    ...(handlers.onModelStatus === undefined ? {} : { onModelStatus: handlers.onModelStatus }),
    ...(handlers.onModelProgress === undefined
      ? {}
      : { onModelProgress: handlers.onModelProgress }),
    onDone: (payload): void => {
      onTerminal();
      handlers.onDone(payload);
    },
    onError: (payload): void => {
      onTerminal();
      handlers.onError(payload);
    },
    onCancelled: (): void => {
      onTerminal();
      handlers.onCancelled();
    },
  };
}

// Reads `response.body` as a text/event-stream, buffering partial lines across
// reads. Dispatches typed events to `handlers`. Respects the passed `signal` —
// when aborted it stops reading without dispatching further events.
async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  streamHandlers: StreamHandlers,
  correlationId: string,
  isStreamEvent: DesktopChatStreamEventGuard,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = "";
  let pendingEvent: DesktopChatStreamEventType | undefined;
  let reachedEof = false;
  let terminated = false;
  const handlers = terminalAwareHandlers(streamHandlers, () => {
    terminated = true;
  });

  try {
    while (!signal.aborted && !terminated) {
      const read = await readWithinIdleLimit(reader, correlationId);
      if (read.done) {
        reachedEof = true;
        break;
      }
      lineBuffer += decoder.decode(read.value, { stream: true });
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      pendingEvent = processSseLines(lines, pendingEvent, handlers, isStreamEvent);
    }
    // Flush any residual content left in lineBuffer when the stream ends
    // naturally (EOF). A proxy or buffer that drops the terminal \n\n would
    // otherwise silently lose the final SSE frame. Skipped on abort because
    // the contract is "stop reading without dispatching further events".
    if (!terminated) signal.throwIfAborted();
    if (reachedEof && lineBuffer !== "") {
      processSseLines([lineBuffer], pendingEvent, handlers, isStreamEvent);
    }
    if (!terminated) throw interruptedDesktopChatStreamError(correlationId);
    if (!reachedEof) void reader.cancel();
  } finally {
    reader.releaseLock();
  }
}

// Issue #152 Layer 3 — POST to /api/desktop/chat/stream with the same
// headers/body as sendDesktopChat. If the response is NOT text/event-stream
// (BFF returned a JSON pre-stream error), only an explicit STREAMING_UNSUPPORTED
// permits a buffered fallback. Other refusals retain their status and correlation. Reads SSE via
// handlers. Respects `signal` (abort stops reading immediately).
//
// RB-6 / ADR-0173 D5 — rebuilt on the same buildBffHeaders/newClientCorrelationId path
// bffFetchJson (./http) uses, instead of a hand-built header object, so a streamed chat request
// carries X-Keiko-Correlation-Id exactly like every other BFF call and a pre-stream failure is
// traceable by the same id on the thrown ApiError or explicit capability fallback.
export async function streamDesktopChat(
  input: SendDesktopChatInput,
  signal: AbortSignal,
  handlers: StreamHandlers,
  correlationId: string,
): Promise<void> {
  const isStreamEvent = await loadDesktopChatStreamEventGuard();
  // Every turn of the page shares one connection, which takes one slot of the origin's stream
  // pool: however many Chats stream at once, connections stay free for a Stop, an approval or a
  // status read (#4681). A turn that waits for that slot starts once one frees up.
  const lane = await openChatTurnLane(signal, {
    correlationId,
    onWaiting: (waiting) => {
      handlers.onConnectionWaiting?.(waiting);
    },
  });
  if (lane === null) throw new ChatStreamAdmissionCancelled();
  try {
    // Checked inside the try: a turn cancelled right after it got its lane gives the lane back.
    if (signal.aborted) throw new ChatStreamAdmissionCancelled();
    await streamDesktopChatTurn(lane, input, signal, handlers, correlationId, isStreamEvent);
  } finally {
    lane.release();
  }
}

async function streamDesktopChatTurn(
  lane: ChatTurnLane,
  input: SendDesktopChatInput,
  signal: AbortSignal,
  handlers: StreamHandlers,
  correlationId: string,
  isStreamEvent: Awaited<ReturnType<typeof loadDesktopChatStreamEventGuard>>,
): Promise<void> {
  const requestInit: RequestInit = {
    method: "POST",
    body: JSON.stringify(input),
    headers: {
      ...CHAT_TURN_MODEL_HEADERS,
      Accept: "text/event-stream",
      "x-keiko-chat-pending-lease": "bounded",
    },
  };
  const res = await startChatTurn(
    lane,
    "/api/desktop/chat/stream",
    { ...requestInit, headers: buildBffHeaders(requestInit, correlationId) },
    signal,
    correlationId,
  );
  const responseCorrelationId = res.headers.get(CORRELATION_HEADER) ?? correlationId;

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const failure = await bffFailure(res, "POST", "/api/desktop/chat/stream");
    failure.correlationId ??= responseCorrelationId;
    if (failure.code !== "STREAMING_UNSUPPORTED") throw failure;
    const unavailable = new StreamingUnavailableError(failure.code, failure.message);
    unavailable.correlationId = failure.correlationId;
    throw unavailable;
  }

  if (res.body === null) {
    const streamingError = new ApiError("INTERNAL", "Response body was null.", res.status);
    streamingError.correlationId = responseCorrelationId;
    throw streamingError;
  }

  handlers.onStarted?.(responseCorrelationId);
  const watched = unsupportedBeforeOutput(handlers);
  await consumeSseStream(res.body, signal, watched.handlers, responseCorrelationId, isStreamEvent);
  throwIfUnsupportedBeforeOutput(watched.unsupported(), responseCorrelationId);
}

function throwIfUnsupportedBeforeOutput(
  unsupported: SseErrorPayload | undefined,
  responseCorrelationId: string,
): void {
  if (unsupported === undefined) return;
  const unavailable = new StreamingUnavailableError(unsupported.code, unsupported.message);
  unavailable.correlationId = unsupported.correlationId ?? responseCorrelationId;
  throw unavailable;
}

// A turn that waited behind the same chat's running turn opens its stream early to keep the
// connection alive (Codex review #5). Its STREAMING_UNSUPPORTED refusal then arrives as an SSE
// error frame instead of a JSON status, so the same buffered fallback stays available when no
// output was delivered yet.
function unsupportedBeforeOutput(handlers: StreamHandlers): {
  readonly handlers: StreamHandlers;
  readonly unsupported: () => SseErrorPayload | undefined;
} {
  let delivered = false;
  let unsupported: SseErrorPayload | undefined;
  const mark =
    <A extends unknown[]>(handler: ((...args: A) => void) | undefined) =>
    (...args: A): void => {
      delivered = true;
      handler?.(...args);
    };
  return {
    handlers: {
      ...handlers,
      onToken: mark(handlers.onToken),
      ...(handlers.onToolExchange === undefined
        ? {}
        : { onToolExchange: mark(handlers.onToolExchange) }),
      ...(handlers.onReadConsent === undefined
        ? {}
        : { onReadConsent: mark(handlers.onReadConsent) }),
      ...(handlers.onWriteApproval === undefined
        ? {}
        : { onWriteApproval: mark(handlers.onWriteApproval) }),
      onError: (payload): void => {
        if (!delivered && payload.code === "STREAMING_UNSUPPORTED") {
          unsupported = payload;
          return;
        }
        handlers.onError(payload);
      },
    },
    unsupported: () => unsupported,
  };
}
