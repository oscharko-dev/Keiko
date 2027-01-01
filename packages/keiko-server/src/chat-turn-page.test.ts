// A turn that waits for an approval outlives its reader. Which events a carried request raises
// decides that, so each case compares it with the same turn on a connection of its own, over a real
// loopback server: a double would only repeat the assumption.
import { once } from "node:events";
import {
  createServer,
  request,
  type ClientRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import {
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import {
  carryChatTurn,
  CHAT_TURN_PAGE_ROUTES,
  CHAT_TURN_PAGES_PER_SESSION_MAX,
} from "./chat-turn-page.js";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";
import {
  createRequestCancellation,
  isDetachedRequestResponse,
  type RequestCancellation,
} from "./request-cancellation.js";
import { STREAMING } from "./route-outcome.js";
import { openSseResponse } from "./sse.js";
import { bindRequestStreamAuthority, writeSseFrame } from "./sse-write.js";
import type { RouteContext } from "./routes.js";

const TURN_PATH = "/api/desktop/chat/stream";
const PAGE = "page-0123456789abcdef";

interface RunningTurn {
  readonly ctx: RouteContext;
  readonly cancellation: RequestCancellation;
}

let server: Server | undefined;
let sink: BufferedServerLogSink;
let port = 0;
const clients: ClientRequest[] = [];
const turns = new Map<string, RunningTurn>();
/** Browser sessions that ended; a request names its own in `x-session`. */
const endedSessions = new Set<string>();

/** A turn's route: it reads its body, then waits, for an approval when `waits`. */
async function runTurn(ctx: RouteContext, waits: boolean): Promise<void> {
  const cancellation = createRequestCancellation(ctx, "client gone", {
    retainOnClose: () => waits,
  });
  turns.set(ctx.correlationId ?? "", { ctx, cancellation });
  ctx.req.resume();
  await once(ctx.req, "end").catch(() => undefined);
  turns.set(ctx.correlationId ?? "", { ctx, cancellation });
}

async function answer(ctx: RouteContext): Promise<void> {
  const route = CHAT_TURN_PAGE_ROUTES.find(({ pattern }) => pattern === ctx.url.pathname);
  if (route !== undefined) {
    const outcome = await route.handler(ctx, {} as Parameters<typeof route.handler>[1]);
    if (outcome === STREAMING) return;
    ctx.res.statusCode = outcome.status;
    ctx.res.end(JSON.stringify(outcome.body));
    return;
  }
  const carriage = carryChatTurn(ctx, TURN_PATH);
  if (carriage.kind === "refused") {
    ctx.res.statusCode = carriage.result.status;
    ctx.res.end();
    return;
  }
  await runTurn(
    carriage.kind === "carried" ? carriage.ctx : ctx,
    ctx.url.searchParams.has("waits"),
  );
}

beforeEach(async () => {
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  server = createServer((req, res) => {
    const correlationId = req.headers["x-turn"];
    const session = req.headers["x-session"];
    const proof = req.headers["x-proof"] ?? session;
    if (typeof session === "string" && typeof proof === "string")
      bindRequestStreamAuthority(req, () => !endedSessions.has(proof), session);
    void answer({
      req,
      res,
      url: new URL(req.url ?? "/", "http://127.0.0.1"),
      params: {},
      correlationId: typeof correlationId === "string" ? correlationId : "page-request",
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  // A carried answer closes after its reader went and writes its line then: the logger of this case
  // stays until every answer has closed, or the line lands in the next case's log.
  await Promise.all([...turns.values()].map(settled));
  resetServerLogger();
  for (const { cancellation } of turns.values()) cancellation.dispose();
  turns.clear();
  endedSessions.clear();
  await new Promise((resolve) => server?.close(resolve));
});

interface Asked {
  readonly client: ClientRequest;
  /** Settles with the status, once the answer's headers arrived. */
  readonly status: Promise<number | undefined>;
  readonly text: () => string;
}

function ask(
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  body?: string,
): Asked {
  let text = "";
  let answered: (status: number | undefined) => void = () => undefined;
  const status = new Promise<number | undefined>((resolve) => {
    answered = resolve;
  });
  const client = request({ host: "127.0.0.1", port, method, path, headers }, (response) => {
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      text += chunk;
    });
    response.on("error", () => undefined);
    answered(response.statusCode);
  });
  client.on("error", () => undefined);
  client.end(body);
  clients.push(client);
  return { client, status, text: () => text };
}

async function openPage(key = PAGE): Promise<Asked> {
  const page = ask("GET", CHAT_TURN_PAGE_PATH, { [CHAT_TURN_PAGE_HEADER]: key });
  expect(await page.status).toBe(200);
  return page;
}

function sendTurn(turn: string, waits: boolean, page?: string): Asked {
  return ask(
    "POST",
    `${TURN_PATH}${waits ? "?waits=1" : ""}`,
    { "x-turn": turn, ...(page === undefined ? {} : { [CHAT_TURN_PAGE_HEADER]: page }) },
    JSON.stringify({ content: "Hello" }),
  );
}

async function running(turn: string): Promise<RunningTurn> {
  return vi.waitFor(() => {
    const found = turns.get(turn);
    if (found === undefined) throw new Error("the turn did not start yet");
    return found;
  });
}

async function closed({ ctx }: RunningTurn): Promise<void> {
  await vi.waitFor(() => {
    expect(ctx.res.destroyed).toBe(true);
  });
}

/** Ends the answer a case left open, and waits until it is over. */
async function settled({ ctx }: RunningTurn): Promise<void> {
  if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.res.end();
  await vi.waitFor(() => {
    expect(ctx.res.destroyed || ctx.res.writableFinished).toBe(true);
  });
}

function lines(op: string): readonly ServerLogEvent[] {
  return sink.events.filter((event) => event.op === op);
}

describe("a carried turn whose reader is gone", () => {
  it("keeps waiting for its approval as a turn on its own connection does", async () => {
    const page = await openPage();
    const direct = sendTurn("direct-turn", true);
    await sendTurn("closed-page-turn", true, PAGE).status;
    await sendTurn("left-turn", true, PAGE).status;
    const direct_ = await running("direct-turn");
    const closedPage = await running("closed-page-turn");
    const left = await running("left-turn");

    const leaving = ask(
      "POST",
      CHAT_TURN_PAGE_LEAVE_PATH,
      { [CHAT_TURN_PAGE_HEADER]: PAGE },
      JSON.stringify({ turn: "left-turn" }),
    );
    expect(await leaving.status).toBe(200);
    direct.client.destroy();
    page.client.destroy();

    for (const turn of [direct_, closedPage, left]) {
      await closed(turn);
      expect(turn.cancellation.signal.aborted).toBe(false);
      expect(isDetachedRequestResponse(turn.ctx.res)).toBe(true);
    }
  });

  it("stops when nothing waits for an approval", async () => {
    const page = await openPage();
    await sendTurn("plain-turn", false, PAGE).status;
    const turn = await running("plain-turn");
    page.client.destroy();
    await closed(turn);
    expect(turn.cancellation.signal.aborted).toBe(true);
  });
});

describe("a carried response its route did not finish", () => {
  it("tells the reader and the log that it was cut", async () => {
    const page = await openPage();
    await sendTurn("cut-turn", false, PAGE).status;
    await sendTurn("whole-turn", false, PAGE).status;
    const cut = await running("cut-turn");
    const whole = await running("whole-turn");
    cut.ctx.res.write("half an answ");
    cut.ctx.res.destroy();
    whole.ctx.res.end("whole");
    await vi.waitFor(() => {
      expect(page.text()).toContain('data: {"key":"cut-turn","cut":true}');
      expect(page.text()).toContain('data: {"key":"whole-turn"}');
    });
    const endings = lines("chat.turn.carried").map(({ correlationId, errorKind, extra }) => ({
      correlationId,
      errorKind,
      ending: extra?.ending,
    }));
    expect(endings).toEqual([
      { correlationId: "cut-turn", errorKind: "unavailable", ending: "cut" },
      { correlationId: "whole-turn", errorKind: undefined, ending: "answered" },
    ]);
  });

  it("reports the page's own queue to a route that sizes its chunks by it", async () => {
    await openPage();
    await sendTurn("sized-turn", false, PAGE).status;
    const { ctx } = await running("sized-turn");
    expect(ctx.res.writableHighWaterMark).toBeGreaterThan(0);
    expect(ctx.res.writableLength).toBeGreaterThanOrEqual(0);
  });
});

describe("what a carried turn's own line says", () => {
  const session = { "x-session": "browser-1" };
  const carried = async (turn: string): Promise<ServerLogEvent> =>
    vi.waitFor(() => {
      const line = lines("chat.turn.carried").find((event) => event.correlationId === turn);
      if (line === undefined) throw new Error("the turn is still open");
      return line;
    });

  it("claims no status for a turn whose reader went before it was answered", async () => {
    const page = await openPage();
    await sendTurn("unanswered-turn", false, PAGE).status;
    await sendTurn("started-turn", false, PAGE).status;
    (await running("started-turn")).ctx.res.write("half");
    await running("unanswered-turn");
    page.client.destroy();
    expect(await carried("unanswered-turn")).toMatchObject({
      status: 0,
      extra: { ending: "page-closed" },
    });
    expect(await carried("started-turn")).toMatchObject({
      status: 200,
      extra: { ending: "page-closed" },
    });
  });

  async function bufferedAfterSessionEnd(): Promise<{ page: Asked; working: RunningTurn }> {
    const page = ask("GET", CHAT_TURN_PAGE_PATH, { [CHAT_TURN_PAGE_HEADER]: PAGE, ...session });
    expect(await page.status).toBe(200);
    for (const turn of ["working-turn", "streaming-turn"])
      expect(
        await ask(
          "POST",
          TURN_PATH,
          { "x-turn": turn, [CHAT_TURN_PAGE_HEADER]: PAGE, ...session },
          "{}",
        ).status,
      ).toBe(202);
    const streaming = await running("streaming-turn");
    const working = await running("working-turn");
    streaming.ctx.res.write("half");
    endedSessions.add("browser-1");
    // The next frame meets the ended session and closes the page with it.
    streaming.ctx.res.write("never sent");
    expect(await carried("streaming-turn")).toMatchObject({ extra: { ending: "page-closed" } });
    expect(streaming.cancellation.signal.aborted).toBe(true);
    expect(page.text()).not.toContain("never sent");
    expect(working.cancellation.signal.aborted).toBe(false);
    return { page, working };
  }

  it("lets a turn that has not begun its answer finish when the browser session ends", async () => {
    const { page, working } = await bufferedAfterSessionEnd();
    working.ctx.res.statusCode = 201;
    working.ctx.res.end("saved");
    expect(await carried("working-turn")).toMatchObject({
      status: 201,
      extra: { ending: "page-closed" },
    });
    expect(page.text()).not.toContain("saved");
  });

  it("lets the same renewed browser stop a buffered turn after its page closed", async () => {
    const { working } = await bufferedAfterSessionEnd();
    const renewed = { ...session, "x-proof": "renewed", [CHAT_TURN_PAGE_HEADER]: PAGE };
    const leave = async (
      headers: Record<string, string>,
      turn = "working-turn",
    ): Promise<string> => {
      const stop = ask("POST", CHAT_TURN_PAGE_LEAVE_PATH, headers, JSON.stringify({ turn }));
      expect(await stop.status).toBe(200);
      await vi.waitFor(() => {
        expect(stop.text()).toContain('"left":');
      });
      return stop.text();
    };
    expect(await leave({ ...renewed, "x-session": "browser-2" })).toContain('"left":false');
    expect(await leave({ [CHAT_TURN_PAGE_HEADER]: PAGE })).toContain('"left":false');
    expect(await leave({ ...renewed, "x-proof": "browser-1" })).toContain('"left":false');
    expect(await leave(renewed, "another-turn")).toContain('"left":false');
    expect(await leave({ ...renewed, [CHAT_TURN_PAGE_HEADER]: PAGE + "-other" })).toContain(
      '"left":false',
    );
    expect(working.cancellation.signal.aborted).toBe(false);

    const late = ask("POST", TURN_PATH, { ...renewed, "x-turn": "late" }, "{}");
    expect(await late.status).toBe(409);
    expect(await ask("GET", CHAT_TURN_PAGE_PATH, renewed).status).toBe(400);
    expect(await leave(renewed)).toContain('"left":true');
    expect(working.cancellation.signal.aborted).toBe(true);
    expect(await carried("working-turn")).toMatchObject({
      extra: { ending: "reader-left", openTurns: 0 },
    });
    expect(await leave(renewed)).toContain('"left":false');
    expect(await ask("GET", CHAT_TURN_PAGE_PATH, renewed).status).toBe(200);
  });

  it("cuts the streamed answer of an ended browser session itself, frame by frame", async () => {
    const page = ask("GET", CHAT_TURN_PAGE_PATH, { [CHAT_TURN_PAGE_HEADER]: PAGE, ...session });
    expect(await page.status).toBe(200);
    const headers = { "x-turn": "framed-turn", [CHAT_TURN_PAGE_HEADER]: PAGE, ...session };
    expect(await ask("POST", TURN_PATH, headers, "{}").status).toBe(202);
    const { ctx } = await running("framed-turn");
    expect(openSseResponse(ctx.res, { correlationId: "framed-turn" })).toBe(true);
    writeSseFrame(ctx.res, "event: token\ndata: {}\n\n", null);
    endedSessions.add("browser-1");
    writeSseFrame(ctx.res, "event: token\ndata: {}\n\n", null);
    expect(await carried("framed-turn")).toMatchObject({
      status: 200,
      errorKind: "unavailable",
      extra: { ending: "cut" },
    });
  });

  it("ends a turn whose sender left while its body was still arriving", async () => {
    await openPage();
    const client = request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: TURN_PATH,
      headers: {
        "x-turn": "half-sent-turn",
        [CHAT_TURN_PAGE_HEADER]: PAGE,
        "Content-Length": "100",
      },
    });
    client.on("error", () => undefined);
    client.write("{");
    const turn = await running("half-sent-turn");
    client.destroy();
    expect(await carried("half-sent-turn")).toMatchObject({
      status: 0,
      extra: { ending: "reader-left" },
    });
    expect(turn.cancellation.signal.aborted).toBe(true);
  });
});

describe("the page's own flow control", () => {
  it("wakes a turn that waited for a slow reader once the page drained", async () => {
    let stream: IncomingMessage | undefined;
    const client = request(
      {
        host: "127.0.0.1",
        port,
        path: CHAT_TURN_PAGE_PATH,
        headers: { [CHAT_TURN_PAGE_HEADER]: PAGE },
      },
      (response) => {
        stream = response;
      },
    );
    client.on("error", () => undefined);
    client.end();
    clients.push(client);
    await vi.waitFor(() => {
      expect(stream).toBeDefined();
    });
    await sendTurn("large-turn", false, PAGE).status;
    const { ctx } = await running("large-turn");
    // More than the loopback buffers take while nobody reads.
    const chunk = "x".repeat(1_000_000);
    let written = 0;
    while (ctx.res.write(chunk) && written < 100) written += 1;
    const drained = once(ctx.res, "drain");
    expect(ctx.res.writableNeedDrain).toBe(true);
    stream?.resume();
    await drained;
    expect(ctx.res.writableNeedDrain).toBe(false);
  });
});

describe("a request that names a page", () => {
  it("never replaces a turn that still runs", async () => {
    await openPage();
    await sendTurn("same-turn", false, PAGE).status;
    const first = await running("same-turn");
    expect(await sendTurn("same-turn", false, PAGE).status).toBe(409);
    expect(lines("chat.turn.page-refused").at(-1)?.extra?.reason).toBe("turn-running");
    expect(first.cancellation.signal.aborted).toBe(false);
  });

  it("counts the pages of its own session only", async () => {
    const open = (key: string, owner: string): Promise<number | undefined> =>
      ask("GET", CHAT_TURN_PAGE_PATH, { [CHAT_TURN_PAGE_HEADER]: key, "x-session": owner }).status;
    for (let index = 0; index < CHAT_TURN_PAGES_PER_SESSION_MAX; index += 1)
      expect(await open(`${PAGE}-${String(index)}`, "browser-1")).toBe(200);
    expect(await open(`${PAGE}-other`, "browser-2")).toBe(200);
    expect(await open(`${PAGE}-more`, "browser-1")).toBe(400);
  });

  it("leaves a turn only for a body that says exactly that", async () => {
    await openPage();
    await sendTurn("kept-turn", false, PAGE).status;
    const { cancellation } = await running("kept-turn");
    const leaving = ask(
      "POST",
      CHAT_TURN_PAGE_LEAVE_PATH,
      { [CHAT_TURN_PAGE_HEADER]: PAGE },
      JSON.stringify({ turn: "kept-turn", also: "this" }),
    );
    expect(await leaving.status).toBe(400);
    expect(cancellation.signal.aborted).toBe(false);
  });

  it("is not carried, and opens no page, once its connection is gone", async () => {
    const key = `${PAGE}-gone`;
    const gone = (method: string, path: string): RouteContext =>
      ({
        req: Object.assign(new PassThrough(), {
          method,
          url: path,
          headers: { [CHAT_TURN_PAGE_HEADER]: key },
          complete: false,
        }).destroy(),
        res: Object.assign(new PassThrough(), { headersSent: false }).destroy(),
        url: new URL(path, "http://127.0.0.1"),
        params: {},
        correlationId: "gone-request",
      }) as unknown as RouteContext;
    expect(carryChatTurn(gone("POST", TURN_PATH), TURN_PATH)).toEqual({ kind: "direct" });
    const open = CHAT_TURN_PAGE_ROUTES.find(({ method }) => method === "GET");
    expect(open?.handler(gone("GET", CHAT_TURN_PAGE_PATH), {} as never)).toBe(STREAMING);
    // The key is free: a page nobody closes would hold it for good.
    await openPage(key);
    expect(lines("chat.turn.page-refused")).toEqual([]);
  });
});

describe("a refused page", () => {
  it("records why and bounds the pages of one session", async () => {
    for (let index = 0; index < CHAT_TURN_PAGES_PER_SESSION_MAX; index += 1)
      await openPage(`${PAGE}-${String(index)}`);
    const more = ask("GET", CHAT_TURN_PAGE_PATH, { [CHAT_TURN_PAGE_HEADER]: `${PAGE}-more` });
    expect(await more.status).toBe(400);
    const repeated = ask("GET", CHAT_TURN_PAGE_PATH, { [CHAT_TURN_PAGE_HEADER]: `${PAGE}-0` });
    expect(await repeated.status).toBe(400);
    expect(await sendTurn("lost-turn", false, "page-that-is-not-open").status).toBe(409);
    const refused = lines("chat.turn.page-refused");
    expect(refused.map(({ extra }) => extra?.reason)).toEqual([
      "too-many-pages",
      "key-in-use",
      "unknown-page",
    ]);
    const last = refused.at(-1);
    if (last === undefined) throw new Error("no refusal was recorded");
    expect(
      expectActivityLogProof("chat.turn.page-refused.line", formatActivityLogProofLine(last)),
    ).toMatchObject({ correlationId: "lost-turn", errorKind: "conflict" });
  });
});
