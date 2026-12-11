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

export type RuntimeLoopbackHandler = (req: IncomingMessage, res: ServerResponse) => void;

export interface RuntimeLoopbackListener {
  readonly port: number;
  /** Serves every later request through `handler`; a second attach replaces the first. */
  attach(handler: RuntimeLoopbackHandler): void;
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
  const server = createServer((req, res) => {
    current(req, res);
  });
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
  return {
    port: address.port,
    attach: (handler): void => {
      current = handler;
    },
    close: () => closeServer(server),
  };
}
