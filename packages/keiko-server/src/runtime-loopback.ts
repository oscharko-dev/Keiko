// The runtime loopback listener (ADR-0141): a second loopback port that serves only the routes a
// confined coding runtime calls itself (`authority: "runtime"`). A native run's sandbox profile
// denies the BFF's human port, and the Windows relay forwards to this port only, so the human and
// public surface is unreachable from a run whatever a route's classification says.
//
// The composition root reserves the port before it composes the handler dependencies, because the
// runtime activation names this port in every run's configuration. Until `createUiServer` attaches
// its runtime-only handler, the listener answers 503.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { UI_HOST } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { errorBody } from "./route-error.js";

/** The environment variable that names the runtime loopback port to the runtime activation. */
export const KEIKO_RUNTIME_PORT_ENV = "KEIKO_RUNTIME_PORT";

/**
 * The ingress budgets of the BFF's loopback listeners (the UI listener uses the same): a client gets
 * 10 seconds for its headers and 30 for its request. Execution and streamed responses keep the
 * runtime's own budgets.
 */
export const RUNTIME_LOOPBACK_HEADERS_TIMEOUT_MS = 10_000;
export const RUNTIME_LOOPBACK_REQUEST_TIMEOUT_MS = 30_000;

interface ReceiveDeadline {
  readonly ms: number;
  readonly res: ServerResponse;
  timer: NodeJS.Timeout | undefined;
  holds: number;
}

const receiveDeadlines = new WeakMap<IncomingMessage, ReceiveDeadline>();

/**
 * The ONE receive deadline of every request on Keiko's loopback listeners (#4698 review), in place
 * of Node's `requestTimeout`, which a request cannot step out of. A request must be received whole
 * (its message complete, read or not) within `receiveMs` of its arrival, or it is answered 408 and
 * its socket ends, exactly as Node does; the headers keep Node's own `headersTimeout`. The only
 * exception is `holdRequestReceiveDeadline`, which the pause gate takes for an authenticated call it
 * holds with its body unread.
 */
export function applyRequestReceiveDeadline(
  server: Server,
  receiveMs = RUNTIME_LOOPBACK_REQUEST_TIMEOUT_MS,
  headersMs = RUNTIME_LOOPBACK_HEADERS_TIMEOUT_MS,
): Server {
  server.headersTimeout = headersMs;
  server.requestTimeout = 0;
  server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => {
    armReceiveDeadline(req, res, receiveMs);
  });
  return server;
}

function armReceiveDeadline(req: IncomingMessage, res: ServerResponse, receiveMs: number): void {
  if (req.complete) return;
  const deadline: ReceiveDeadline = { ms: receiveMs, res, timer: undefined, holds: 0 };
  receiveDeadlines.set(req, deadline);
  const received = (): void => {
    clearTimeout(deadline.timer);
    deadline.timer = undefined;
    receiveDeadlines.delete(req);
  };
  req.once("end", received);
  req.once("close", received);
  startReceiveDeadline(req, deadline);
}

function startReceiveDeadline(req: IncomingMessage, deadline: ReceiveDeadline): void {
  clearTimeout(deadline.timer);
  deadline.timer = setTimeout(() => {
    deadline.timer = undefined;
    expireReceive(req, deadline.res);
  }, deadline.ms);
  deadline.timer.unref();
}

// What Node does when its own request timeout runs out: a 408 unless this request's response
// already began (also on a kept-alive or pipelined socket), then the socket ends.
function expireReceive(req: IncomingMessage, res: ServerResponse): void {
  if (req.complete) return;
  const { socket } = req;
  if (socket.writable && !res.headersSent)
    socket.write("HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n");
  socket.destroy();
}

/**
 * Suspends the receive deadline of `req` while the pause gate holds the authenticated call it
 * carries, its body unread; the returned function ends the hold and gives the request a fresh,
 * whole deadline to be received in. A request the deadline does not watch (already received, or
 * served by a listener without the rule) is left as it is. Idempotent.
 */
export function holdRequestReceiveDeadline(req: IncomingMessage): () => void {
  const deadline = receiveDeadlines.get(req);
  if (deadline === undefined) return () => undefined;
  deadline.holds += 1;
  clearTimeout(deadline.timer);
  deadline.timer = undefined;
  let held = true;
  return (): void => {
    if (!held) return;
    held = false;
    deadline.holds -= 1;
    if (deadline.holds === 0 && receiveDeadlines.get(req) === deadline)
      startReceiveDeadline(req, deadline);
  };
}

export type RuntimeLoopbackHandler = (req: IncomingMessage, res: ServerResponse) => void;
export type RuntimeLoopbackFaultHandler = (error: Error) => void;

export interface RuntimeLoopbackListener {
  readonly port: number;
  /** The bound listener, for its owner's lifetime wiring; serve requests through `attach`. */
  readonly server: Server;
  /**
   * Serves every later request through `handler`; a second attach replaces the first. A fault of
   * the bound listener goes to `onFault`, so the server that owns it shuts both listeners down.
   */
  attach(handler: RuntimeLoopbackHandler, onFault: RuntimeLoopbackFaultHandler): void;
  close(): Promise<void>;
}

function answerNotReady(_req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(
    JSON.stringify(errorBody("STARTUP_RECOVERY_PENDING", "Startup recovery is still in progress.")),
  );
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  server.closeAllConnections();
  // The only close error is "not running", which is the state this asks for.
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/** Binds a fresh loopback port, on `UI_HOST` only, chosen by the operating system. */
export async function listenRuntimeLoopback(): Promise<RuntimeLoopbackListener> {
  let current: RuntimeLoopbackHandler = answerNotReady;
  let fault: RuntimeLoopbackFaultHandler | undefined;
  let pendingFault: Error | undefined;
  const server = createServer((req, res) => {
    current(req, res);
  });
  applyRequestReceiveDeadline(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, UI_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    throw new Error("runtime-loopback-address-unavailable");
  }
  // A fault before any owner attached is held for it: no listener fault is ever thrown or lost.
  server.on("error", (error: Error) => {
    if (fault === undefined) pendingFault ??= error;
    else fault(error);
  });
  return {
    port: address.port,
    server,
    attach: (handler, onFault): void => {
      current = handler;
      fault = onFault;
      if (pendingFault !== undefined) onFault(pendingFault);
      pendingFault = undefined;
    },
    close: () => closeServer(server),
  };
}
