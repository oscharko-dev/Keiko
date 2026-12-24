// The answer of one Chat turn, whichever way the installed release delivers it.
//
// Up to 1.8.0 a turn's own request carries the answer. Later releases accept that request with an
// empty 202 and send the answer (status, headers, body) as frames on the one stream the page keeps
// for its turns (`GET /api/desktop/chat/turns`). That stream stays open, so Playwright never
// returns its body: a DevTools session per page reads it beside the page and leaves the product
// under test unchanged.
//
// Every case reads a turn through this module. The older delivery passes through as the Playwright
// response itself; a carried one gets the same reading methods over its frames. Nothing falls back
// to the empty 202: an answer that is missing, cut or ambiguous fails the case.
import { Buffer } from "node:buffer";
import { setTimeout, clearTimeout } from "node:timers";
import { URL } from "node:url";
import { TextDecoder } from "node:util";
import {
  CHAT_TURN_CARRIED,
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_NOT_CARRIED,
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { errors } from "@playwright/test";
import { check } from "../desktop/proof.mjs";

const correlationHeader = "x-keiko-correlation-id";
/** The browser contexts' own default timeout (`browserContext`). */
const answerDeadlineMs = 25_000;
const maximumTurnLength = 8 * 1024 ** 2;
const frameEnd = /\r?\n\r?\n/u;

const observers = new WeakMap();
const carriedAnswers = new WeakMap();

function carriage(response) {
  return response.headers()[CHAT_TURN_CARRIED_HEADER];
}

function isCarriedTurn(response) {
  return carriage(response) === CHAT_TURN_CARRIED;
}

/** The page could not carry this turn. It did not start, and the page sends it once more. */
function carriageRefused(response) {
  return carriage(response) === CHAT_TURN_NOT_CARRIED;
}

function readFrame(block) {
  const lines = block.split(/\r?\n/u);
  const event = lines.find((line) => line.startsWith("event:"))?.slice(6);
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5));
  if (event === undefined || data.length === 0) return undefined;
  return { event: event.trim(), value: JSON.parse(data.join("\n")) };
}

function openTurn() {
  const [headed, ended] = [Promise.withResolvers(), Promise.withResolvers()];
  const unread = { head: undefined, text: "", over: false, failure: undefined };
  // `closed` says that no `mux-end` follows for this turn any more.
  return { headed, ended, ...unread, closed: false };
}

/** Nothing follows for this turn. Whoever waits for it continues and finds the failure. */
function finishTurn(turn, failure) {
  if (turn.over) return;
  turn.over = true;
  turn.failure = failure;
  turn.headed.resolve();
  turn.ended.resolve();
}

/**
 * The turns one page received. A turn is named by the correlation of its request; a turn sent
 * again keeps that name, and the server runs one turn of a name at a time, so the nth accepted
 * request of a name owns its nth answer.
 */
class CarriedTurns {
  #names = new Map();

  #name(key) {
    let name = this.#names.get(key);
    if (name === undefined) {
      const counts = { accepted: 0, paths: new Set(), resent: 0 };
      name = { turns: [], ...counts, current: undefined, doubtful: false };
      this.#names.set(key, name);
    }
    return name;
  }

  #turn(key, index) {
    const { turns } = this.#name(key);
    while (turns.length <= index) turns.push(openTurn());
    return turns[index];
  }

  /** Counts one accepted request and returns which of its name's answers it owns. */
  accept(key, path) {
    const name = this.#name(key);
    const index = name.accepted++;
    name.paths.add(path);
    this.#turn(key, index);
    return index;
  }

  /**
   * A request that went past the page's stream. After an accepted one of its name on its path it
   * sends the turn again; before that it is the direct send of a turn that was not carried.
   */
  direct(key, path) {
    const name = this.#name(key);
    if (name.paths.has(path)) name.resent += 1;
  }

  /** How many requests sent a turn of this name that the server may have run. */
  sent(key) {
    const name = this.#name(key);
    return name.accepted + name.resent;
  }

  /** A request ended without telling whether the server ran it: its name proves nothing more. */
  doubt(key) {
    this.#name(key).doubtful = true;
  }

  /** The next turn of a name to receive an answer: the first one that is not over. */
  #next(key) {
    const name = this.#name(key);
    const waiting = name.turns.findIndex((turn) => !turn.over);
    name.current = this.#turn(key, waiting === -1 ? name.turns.length : waiting);
    return name.current;
  }

  #head(key, { status, headers }) {
    const { current } = this.#name(key);
    // Two answers claim one request: neither may be read as its answer.
    if (current !== undefined && !current.over) {
      current.head = undefined;
      finishTurn(current, "chat-turn-answer-ambiguous");
      return;
    }
    const turn = this.#next(key);
    turn.head = { status, headers };
    turn.headed.resolve();
  }

  #body(key, text) {
    const { current } = this.#name(key);
    if (current === undefined || current.over) return;
    current.text += text;
    if (current.text.length > maximumTurnLength) finishTurn(current, "chat-turn-answer-oversized");
  }

  #end(key, cut) {
    const { current } = this.#name(key);
    // A turn that is over but not closed was given up on: this end is still its own.
    const turn = current === undefined || current.closed ? this.#next(key) : current;
    turn.closed = true;
    const whole = cut !== true && turn.head !== undefined;
    finishTurn(turn, whole ? undefined : "chat-turn-answer-cut");
  }

  receive({ event, value }) {
    if (typeof value?.key !== "string") return;
    if (event === "mux-head") this.#head(value.key, value);
    else if (event === "mux") this.#body(value.key, value.text ?? "");
    else if (event === "mux-end") this.#end(value.key, value.cut);
  }

  /** The page's stream is gone: what it had not finished never arrives. */
  lost() {
    for (const { turns } of this.#names.values())
      for (const turn of turns) {
        finishTurn(turn, "chat-turn-answer-lost");
        turn.closed = true;
      }
  }

  #certain(key) {
    check(!this.#name(key).doubtful, "chat-turn-answer-ambiguous");
  }

  async head(key, index) {
    const turn = this.#turn(key, index);
    await turn.headed.promise;
    this.#certain(key);
    check(turn.head !== undefined, turn.failure);
    return turn.head;
  }

  async text(key, index) {
    const turn = this.#turn(key, index);
    await turn.ended.promise;
    this.#certain(key);
    check(turn.failure === undefined, turn.failure);
    return turn.text;
  }
}

/** Splits the page's stream into frames, over any chunk and character boundary. */
function carriedFrameReader(receive) {
  const decoder = new TextDecoder();
  let rest = "";
  return (bytes) => {
    rest += decoder.decode(bytes, { stream: true });
    for (let end = frameEnd.exec(rest); end !== null; end = frameEnd.exec(rest)) {
      const frame = readFrame(rest.slice(0, end.index));
      rest = rest.slice(end.index + end[0].length);
      if (frame !== undefined) receive(frame);
    }
  };
}

// The body that arrived before the subscription comes with its reply, later chunks as events. The
// two can overtake each other on their way here, so chunks wait until the earlier body is placed.
function streamSubscription(session, requestId, read) {
  let early = [];
  const receive = (data) => {
    if (early === undefined) read(Buffer.from(data, "base64"));
    else early.push(data);
  };
  const opened = session.send("Network.streamResourceContent", { requestId }).then((reply) => {
    read(Buffer.from(reply.bufferedData, "base64"));
    const waiting = early;
    early = undefined;
    for (const data of waiting) receive(data);
  });
  return { receive, opened };
}

async function readPageStreams(session, turns, origin) {
  const streams = new Map();
  session.on("Network.responseReceived", ({ requestId, response }) => {
    const url = new URL(response.url);
    if (url.origin !== origin() || url.pathname !== CHAT_TURN_PAGE_PATH || response.status !== 200)
      return;
    const read = carriedFrameReader((frame) => turns.receive(frame));
    const stream = streamSubscription(session, requestId, read);
    streams.set(requestId, stream);
    stream.opened.catch(() => turns.lost());
  });
  session.on("Network.dataReceived", ({ requestId, data }) => {
    if (data !== undefined) streams.get(requestId)?.receive(data);
  });
  const closed = ({ requestId }) => {
    const stream = streams.get(requestId);
    if (stream === undefined) return;
    streams.delete(requestId);
    // Everything received before the close is placed first. The page opens its next stream only
    // after this one ended, so a turn that waits now can only have been on a closed one.
    stream.opened.then(
      () => {
        if (streams.size === 0) turns.lost();
      },
      () => undefined,
    );
  };
  session.on("Network.loadingFinished", closed);
  session.on("Network.loadingFailed", closed);
  await session.send("Network.enable");
}

function leftTurn(request) {
  if (request.method() !== "POST" || new URL(request.url()).pathname !== CHAT_TURN_PAGE_LEAVE_PATH)
    return undefined;
  return request.postDataJSON()?.turn;
}

function turnKey(request) {
  const key = request.headers()[correlationHeader];
  check(key, "chat-turn-correlation");
  return key;
}

function pathOf(request) {
  return new URL(request.url()).pathname;
}

function countAcceptedTurns(page, turns) {
  const owned = new WeakMap();
  page.on("response", (response) => {
    if (!isCarriedTurn(response)) return;
    const request = response.request();
    const key = turnKey(request);
    owned.set(request, { key, index: turns.accept(key, pathOf(request)) });
  });
  page.on("requestfailed", (request) => {
    if (request.headers()[CHAT_TURN_PAGE_HEADER] !== undefined && request.method() === "POST")
      turns.doubt(turnKey(request));
  });
  return owned;
}

/** Which requests their page left, and which were sent again past the page's stream. */
function followRequests(page, turns) {
  const left = new WeakSet();
  const carried = new Map();
  page.on("request", (request) => {
    const leaving = leftTurn(request);
    // A leave is for the attempt that runs: the latest one sent under its name.
    if (leaving !== undefined) {
      const attempt = carried.get(leaving);
      if (attempt !== undefined) left.add(attempt);
      return;
    }
    const key = request.headers()[correlationHeader];
    if (request.method() !== "POST" || key === undefined) return;
    if (request.headers()[CHAT_TURN_PAGE_HEADER] === undefined) turns.direct(key, pathOf(request));
    else carried.set(key, request);
  });
  return left;
}

function observePage(context, page) {
  const turns = new CarriedTurns();
  const owned = countAcceptedTurns(page, turns);
  const left = followRequests(page, turns);
  const ready = context
    .newCDPSession(page)
    .then((session) => readPageStreams(session, turns, () => new URL(page.url()).origin));
  // Only a case that reads a carried turn needs the session; it then reports the failure itself.
  ready.catch(() => undefined);
  return { turns, owned, left, ready };
}

/** Reads the turn stream of every page of a browser context. Call it before the first page opens. */
export function observeChatTurnPages(context) {
  context.on("page", (page) => observers.set(page, observePage(context, page)));
}

function observerOf(request) {
  const observer = observers.get(request.frame().page());
  check(observer, "chat-turn-page-unobserved");
  return observer;
}

/** `work`, failed after `timeout`; without one it is waited for as long as it takes. */
async function within(work, timeout) {
  if (timeout === undefined) return work;
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new errors.TimeoutError(`No Chat turn answer within ${String(timeout)} ms`));
    }, timeout);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function carriedAnswer(response, turns, { key, index }, head, timeout) {
  const text = () => within(turns.text(key, index), timeout);
  const headers = () => ({ ...head.headers });
  const answer = {
    request: () => response.request(),
    url: () => response.url(),
    status: () => head.status,
    ok: () => head.status >= 200 && head.status < 300,
    headers,
    headerValue: (name) => Promise.resolve(headers()[name.toLowerCase()] ?? null),
    text,
    json: async () => JSON.parse(await text()),
  };
  carriedAnswers.set(answer, () => turns.sent(key));
  return answer;
}

/** Whether this answer was read from the page's stream, where its text is always the whole one. */
export function isCarriedAnswer(answer) {
  return carriedAnswers.has(answer);
}

/** How many requests the page sent under this carried answer's correlation. */
export function carriedTurnRequests(answer) {
  return carriedAnswers.get(answer)?.();
}

/**
 * The turn's answer behind the response of its request: that response itself, or for a carried
 * turn an object that reads the same way. It resolves when the answer's status is known.
 */
export async function chatTurnAnswer(response, { timeout = answerDeadlineMs } = {}) {
  return readAnswer(response, timeout, timeout);
}

async function readAnswer(response, headTimeout, textTimeout) {
  check(!carriageRefused(response), "chat-turn-not-started");
  if (!isCarriedTurn(response)) return response;
  const request = response.request();
  const { turns, owned, ready } = observerOf(request);
  const turn = owned.get(request);
  check(turn, "chat-turn-page-unobserved");
  const head = await within(
    ready.then(() => turns.head(turn.key, turn.index)),
    headTimeout,
  );
  return carriedAnswer(response, turns, turn, head, textTimeout);
}

/** Waits for the answer of the turn whose request matches. */
export async function waitForChatTurn(page, matches, { timeout = answerDeadlineMs } = {}) {
  const response = await page.waitForResponse(
    (reply) =>
      reply.request().method() === "POST" && matches(reply.request()) && !carriageRefused(reply),
    { timeout },
  );
  return chatTurnAnswer(response, { timeout });
}

/** The answer of a turn whose request was already seen, however long ago it was accepted. */
export async function answerToChatTurn(request, { timeout = answerDeadlineMs } = {}) {
  const response = await within(request.response(), timeout);
  check(response, "chat-turn-answer-lost");
  return chatTurnAnswer(response, { timeout });
}

/**
 * Reports each turn's answer once its status is known. `refused` names a request whose turn did not
 * start. An answer that never arrives is not reported, so its observer keeps it as unanswered;
 * `failed` gets the reason.
 */
export function onChatTurnAnswer(
  page,
  { answered, refused = () => undefined, failed = () => undefined },
) {
  let observing = true;
  const received = (response) => {
    if (carriageRefused(response)) return refused(response.request());
    if (!isCarriedTurn(response)) return answered(response);
    // No deadline for the status: the answer is reported however late, as a direct one is.
    readAnswer(response, undefined, answerDeadlineMs).then(
      (answer) => {
        if (observing) answered(answer);
      },
      (error) => {
        if (observing) failed(response.request(), error);
      },
    );
  };
  page.on("response", received);
  return () => {
    observing = false;
    page.off("response", received);
  };
}

/** Whether the browser gave the turn up: it dropped the request, or left the turn on its page. */
export function chatTurnLeft(request) {
  if (request.failure()?.errorText === "net::ERR_ABORTED") return true;
  return observers.get(request.frame().page())?.left.has(request) === true;
}

/**
 * The closing line of each turn sent to `path`, with the turn's own status and whether its reader
 * left early. A carried turn closes with `chat.turn.carried`; until then it has no closing line.
 * The nth accepted request of a correlation owns its nth closing line, as in `CarriedTurns`.
 */
export function chatTurnClosures(rows, path) {
  const closings = Map.groupBy(
    rows.filter((row) => row.op === "chat.turn.carried"),
    (row) => row.correlationId,
  );
  // A turn the page could not carry never started: the line of that 409 closes nothing.
  const refusals = Map.groupBy(
    rows.filter((row) => row.op === "chat.turn.page-refused"),
    (row) => row.correlationId,
  );
  const requests = rows.filter(
    (row) =>
      row.op === "request" &&
      row.method === "POST" &&
      row.path === path &&
      !(row.status === 409 && refusals.get(row.correlationId)?.shift()),
  );
  return requests.flatMap((row) => {
    if (row.status !== 202) return [row];
    const closing = closings.get(row.correlationId)?.shift();
    if (closing === undefined) return [];
    return [{ ...row, status: closing.status, aborted: closing.ending !== "answered" }];
  });
}
