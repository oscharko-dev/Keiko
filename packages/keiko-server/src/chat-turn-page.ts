// Five parallel Chats (issue 4931): every open turn used to hold one of the six HTTP/1.1
// connections a browser keeps per origin, for as long as its model worked, so the page's other
// requests waited for up to ten seconds behind the turns. A page now opens ONE stream for its turns
// and sends each turn as a short request naming that page. The turn's route runs unchanged against
// a double of its request and response; what it answers (status, headers, body, SSE frames) travels
// on the page's stream, and the request itself is answered as soon as its body has arrived.
//
// Nothing is replayed: a page stream that closes ends its turns exactly as a dropped connection
// ended a turn before, and the turn's own cancellation, detached approval and storage rules decide
// what that means.
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { CHAT_TURN_CARRIED_PATHS } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  CHAT_TURN_CARRIED,
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_NOT_CARRIED,
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
  CHAT_TURN_PAGE_UNAVAILABLE,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { MAX_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { readJsonRequestBodyOutcome } from "./bounded-request-body.js";
import {
  CORRELATION_HEADER,
  CORRELATION_RESPONSE_HEADER,
  correlationIdOrUnknown,
} from "./correlation.js";
import { MultiplexedStreamResponse, writeOuter } from "./multiplexed-stream-response.js";
import { getServerLogger } from "./observability/index.js";
import { requestAlreadyClosed } from "./request-cancellation.js";
import { STREAMING } from "./route-outcome.js";
import type { HandlerOutcome, RouteContext, RouteDefinition, RouteResult } from "./routes.js";
import { openSseResponse, startSseHeartbeat } from "./sse.js";
import {
  isRequestAuthorityEnded,
  requestStreamOwner,
  shareRequestStreamAuthority,
} from "./sse-write.js";

/** Turns one page carries at once: every Chat at the largest limit, plus a queued one each. */
export const CHAT_TURN_PAGE_MAX_TURNS = 2 * MAX_PARALLEL_SESSION_LIMIT;
/** Open pages of one browser session: one per browser tab with a running turn. */
export const CHAT_TURN_PAGES_PER_SESSION_MAX = 16;
const PAGE_KEY = /^[A-Za-z0-9-]{16,64}$/u;
const LEAVE_MAX_BYTES = 1_024;
const CARRIED_PATHS: ReadonlySet<string> = new Set(CHAT_TURN_CARRIED_PATHS);

// `cut`: the server destroyed the response before its route finished it.
const TURN_ENDINGS = ["answered", "cut", "reader-left", "page-closed"] as const;
type TurnEnding = (typeof TURN_ENDINGS)[number];
type ReaderEnding = Extract<TurnEnding, "reader-left" | "page-closed">;

const PAGE_REFUSALS = [
  "invalid-key",
  "key-in-use",
  "too-many-pages",
  "unknown-page",
  "foreign-page",
  "turn-running",
  "page-full",
] as const;
type PageRefusal = (typeof PAGE_REFUSALS)[number];

const CHAT_TURN_CARRIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.turn.carried",
  category: "http",
  owner: "keiko-server",
  emitter: "chat-turn-page.logCarriedTurn",
  fields: {
    ending: { type: "string", dataClass: "closed-enum", values: TURN_ENDINGS, required: true },
    // Turns the same page still carried when this one ended.
    openTurns: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn-page"],
  proofIds: ["chat.turn.carried.line"],
  releaseImpact: "patch",
});

const CHAT_TURN_PAGE_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.turn.page-refused",
  category: "http",
  owner: "keiko-server",
  emitter: "chat-turn-page.logPageRefusal",
  fields: {
    reason: { type: "string", dataClass: "closed-enum", values: PAGE_REFUSALS, required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn-page"],
  proofIds: ["chat.turn.page-refused.line"],
  releaseImpact: "patch",
});

/**
 * One carried turn's response. It forwards what its route writes as the page's `mux` frames, after
 * one `mux-head` frame with the status and the headers the page's reader builds its response from.
 */
class CarriedTurnResponse extends MultiplexedStreamResponse {
  private headForwarded = false;

  public constructor(
    outer: ServerResponse,
    key: string,
    correlationId: string,
    /** The stream guards read a response's request to learn whose session it belongs to. */
    public readonly req: IncomingMessage,
  ) {
    super(outer, key, correlationId);
  }

  public override flushHeaders(): void {
    super.flushHeaders();
    this.forwardHead();
  }

  public override write(chunk: unknown): boolean {
    this.forwardHead();
    return super.write(chunk);
  }

  public override end(chunk?: unknown): this {
    this.forwardHead();
    return super.end(chunk);
  }

  /** A response its route did not finish must not read as a whole one, as on its own connection. */
  protected override endDetails(): { readonly cut: true } | undefined {
    return this.writableEnded ? undefined : { cut: true };
  }

  private forwardHead(): void {
    if (this.headForwarded || this.destroyed || this.writableEnded) return;
    this.headForwarded = true;
    this.headersSent = true;
    const contentType = this.getHeader("content-type");
    const head = {
      key: this.key,
      status: this.statusCode,
      headers: {
        ...(typeof contentType === "string" ? { "content-type": contentType } : {}),
        [CORRELATION_RESPONSE_HEADER.toLowerCase()]: this.correlationId,
      },
    };
    writeOuter(
      this.outer,
      `event: mux-head\ndata: ${JSON.stringify(head)}\n\n`,
      this.correlationId,
    );
  }
}

interface CarriedTurn {
  readonly res: CarriedTurnResponse;
  readonly end: (ending: ReaderEnding) => void;
}

interface TurnPage {
  readonly key: string;
  closed: boolean;
  readonly outer: ServerResponse;
  readonly owner: string | undefined;
  readonly turns: Map<string, CarriedTurn>;
}

const pages = new Map<string, TurnPage>();

function pageKeyOf(req: IncomingMessage): string | undefined {
  const value = req.headers[CHAT_TURN_PAGE_HEADER];
  return typeof value === "string" ? value : undefined;
}

/** The page a request names, when the same browser session opened it. */
function ownPage(req: IncomingMessage): TurnPage | "unknown-page" | "foreign-page" {
  const page = pages.get(pageKeyOf(req) ?? "");
  if (page === undefined) return "unknown-page";
  return page.owner === requestStreamOwner(req) ? page : "foreign-page";
}

function pagesOf(owner: string | undefined): number {
  return [...pages.values()].filter((page) => page.owner === owner).length;
}

function refusal(
  status: number,
  code: string,
  message: string,
  correlationId?: string,
): RouteResult {
  return {
    status,
    body: { error: { code, message, ...(correlationId === undefined ? {} : { correlationId }) } },
  };
}

// The answer never says which of these it was: another session's page is as unknown as none.
function logPageRefusal(correlationId: string | undefined, reason: PageRefusal): void {
  getServerLogger().warn(
    activityLogEvent(
      CHAT_TURN_PAGE_REFUSED,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: reason === "foreign-page" ? "authority-denied" : "conflict",
      },
      { reason, completeness: "complete", loss: "none" },
    ),
  );
}

function pageKeyRefusal(key: string, owner: string | undefined): PageRefusal | undefined {
  if (!PAGE_KEY.test(key)) return "invalid-key";
  if (pages.has(key)) return "key-in-use";
  return pagesOf(owner) >= CHAT_TURN_PAGES_PER_SESSION_MAX ? "too-many-pages" : undefined;
}

/** GET /api/desktop/chat/turns -- the one stream that carries every turn its page sends. */
function handleChatTurnPage(ctx: RouteContext): HandlerOutcome {
  const key = pageKeyOf(ctx.req) ?? "";
  const refused = pageKeyRefusal(key, requestStreamOwner(ctx.req));
  if (refused !== undefined) {
    logPageRefusal(ctx.correlationId, refused);
    return refusal(
      400,
      "CHAT_TURN_PAGE_INVALID",
      "The page's Chat stream could not be opened.",
      ctx.correlationId,
    );
  }
  // Its close event is already over: nothing would ever take the page out again.
  if (requestAlreadyClosed(ctx)) return STREAMING;
  const page: TurnPage = {
    key,
    closed: false,
    outer: ctx.res,
    owner: requestStreamOwner(ctx.req),
    turns: new Map(),
  };
  // Registered before the stream opens: its headers tell the page that turns may be sent.
  pages.set(key, page);
  ctx.res.on("drain", () => {
    for (const { res } of page.turns.values()) res.outerDrained();
  });
  ctx.res.once("close", () => {
    // A buffered turn may outlive this stream. Keep its page reserved for an explicit
    // Stop from the same renewed owner until the last route settles.
    page.closed = true;
    if (page.turns.size === 0) pages.delete(key);
    // A tab that closed ends its turns as a dropped connection does. A browser session that ended
    // only cuts what already streams: a turn whose model call is under way and needs no further one
    // finishes and saves it.
    const sessionEnded = isRequestAuthorityEnded(ctx.req);
    // Ending a turn removes it; a Map iterator passes a removed entry safely.
    for (const turn of page.turns.values())
      if (!sessionEnded || turn.res.headersSent) turn.end("page-closed");
  });
  if (openSseResponse(ctx.res, { correlationId: ctx.correlationId })) startSseHeartbeat(ctx.res);
  return STREAMING;
}

function leavingTurnKey(value: Record<string, unknown>): string | undefined {
  const { turn, ...rest } = value;
  return typeof turn === "string" && Object.keys(rest).length === 0 ? turn : undefined;
}

/** POST /api/desktop/chat/turns/leave -- the reader of one carried turn left; idempotent. */
async function handleLeaveChatTurn(ctx: RouteContext): Promise<RouteResult> {
  const body = await readJsonRequestBodyOutcome(ctx.req, LEAVE_MAX_BYTES, ctx.correlationId);
  if (body.kind === "rejected") return body.response;
  const key = leavingTurnKey(body.value);
  if (key === undefined)
    return refusal(400, "BAD_REQUEST", "The Chat turn is not named.", ctx.correlationId);
  const page = ownPage(ctx.req);
  const turn =
    typeof page === "string" || isRequestAuthorityEnded(ctx.req) ? undefined : page.turns.get(key);
  turn?.end("reader-left");
  return { status: 200, body: { left: turn !== undefined } };
}

function logCarriedTurn(
  correlationId: string,
  status: number,
  startedAt: number,
  ending: TurnEnding,
  openTurns: number,
): void {
  getServerLogger().info(
    activityLogEvent(
      CHAT_TURN_CARRIED_OPERATION,
      {
        correlationId,
        status,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(ending === "cut" ? { errorKind: "unavailable" as const } : {}),
      },
      { ending, openTurns, completeness: "complete", loss: "none" },
    ),
  );
}

// The route reads its body from this double. The page's stream carries the answer, so the short
// request ending is not the reader leaving: only its abort before the body arrived is.
function turnRequest(
  ctx: RouteContext,
  correlationId: string,
): PassThrough & { readonly complete: boolean } {
  const { req } = ctx;
  const { [CHAT_TURN_PAGE_HEADER]: _page, "accept-encoding": _encoding, ...headers } = req.headers;
  const double = Object.assign(new PassThrough(), {
    headers: { ...headers, [CORRELATION_HEADER]: correlationId },
    method: req.method,
    url: req.url,
    socket: req.socket,
    complete: false,
  });
  double.once("end", () => {
    double.complete = true;
  });
  // A body its route stops reading (too large, malformed) is reported by that route.
  double.on("error", () => undefined);
  shareRequestStreamAuthority(req, double as unknown as IncomingMessage);
  req.pipe(double);
  return double;
}

function answerShort(ctx: RouteContext): void {
  const { res } = ctx;
  if (res.headersSent || res.destroyed) return;
  res.statusCode = 202;
  res.setHeader(CHAT_TURN_CARRIED_HEADER, CHAT_TURN_CARRIED);
  res.setHeader("Content-Length", 0);
  res.end();
}

/** What the dispatcher does with a request: run it as it is, refuse it, or run it for its page. */
export type ChatTurnCarriage =
  | { readonly kind: "direct" }
  | { readonly kind: "refused"; readonly result: RouteResult }
  | { readonly kind: "carried"; readonly ctx: RouteContext };

function turnRefusal(page: TurnPage, key: string): PageRefusal | undefined {
  if (page.closed) return "unknown-page";
  if (page.turns.has(key)) return "turn-running";
  return page.turns.size >= CHAT_TURN_PAGE_MAX_TURNS ? "page-full" : undefined;
}

/** Whether a turn request names a page, and if so the context its route runs in instead. */
export function carryChatTurn(ctx: RouteContext, pattern: string): ChatTurnCarriage {
  if (pageKeyOf(ctx.req) === undefined || !CARRIED_PATHS.has(pattern)) return { kind: "direct" };
  // A sender that left before its body arrived: the route sees that on the request itself.
  if (ctx.req.destroyed && !ctx.req.complete) return { kind: "direct" };
  const page = ownPage(ctx.req);
  const key = correlationIdOrUnknown(ctx.correlationId);
  const refused = typeof page === "string" ? page : turnRefusal(page, key);
  if (typeof page === "string" || refused !== undefined) {
    logPageRefusal(ctx.correlationId, refused ?? "unknown-page");
    ctx.req.resume();
    return {
      kind: "refused",
      result: {
        ...refusal(
          409,
          CHAT_TURN_PAGE_UNAVAILABLE,
          "The page's Chat stream cannot carry this turn.",
          ctx.correlationId,
        ),
        headers: { [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_NOT_CARRIED },
      },
    };
  }
  return { kind: "carried", ctx: startCarriedTurn(ctx, page, key) };
}

/** How a turn ended that its reader did not end. A finished answer needs a page to arrive on. */
function routeEnding(page: TurnPage, res: CarriedTurnResponse): TurnEnding {
  if (!res.writableEnded) return "cut";
  return page.outer.destroyed ? "page-closed" : "answered";
}

function startCarriedTurn(ctx: RouteContext, page: TurnPage, key: string): RouteContext {
  const startedAt = Date.now();
  const req = turnRequest(ctx, key);
  const incoming = req as unknown as IncomingMessage;
  const res = new CarriedTurnResponse(page.outer, key, key, incoming);
  let readerEnding: ReaderEnding | undefined;
  const end = (cause: ReaderEnding): void => {
    if (res.destroyed || res.writableEnded) return;
    readerEnding = cause;
    // As a dropped connection: the response closes, and the request aborts only while its body is
    // still arriving. A turn that waits for an approval keeps waiting after its reader left.
    res.closeWithConnection();
    if (!req.complete) req.emit("aborted");
    req.destroy();
  };
  page.turns.set(key, { res, end });
  res.once("close", () => {
    page.turns.delete(key);
    if (page.closed && page.turns.size === 0) pages.delete(page.key);
    // A route may answer before it read the whole body; the short request must still end.
    ctx.req.unpipe(req);
    ctx.req.resume();
    logCarriedTurn(
      key,
      res.headersSent ? res.statusCode : 0,
      startedAt,
      readerEnding ?? routeEnding(page, res),
      page.turns.size,
    );
  });
  ctx.req.once("end", () => {
    answerShort(ctx);
  });
  ctx.req.once("aborted", () => {
    end("reader-left");
  });
  return { ...ctx, req: incoming, res: res as unknown as ServerResponse };
}

export const CHAT_TURN_PAGE_ROUTES: readonly RouteDefinition[] = [
  { method: "GET", pattern: CHAT_TURN_PAGE_PATH, handler: handleChatTurnPage, authority: "human" },
  {
    method: "POST",
    pattern: CHAT_TURN_PAGE_LEAVE_PATH,
    handler: handleLeaveChatTurn,
    authority: "human",
  },
];
