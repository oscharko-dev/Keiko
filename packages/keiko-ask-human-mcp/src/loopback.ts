import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  checkAskHumanBearer,
  checkAskHumanLoopback,
  createAskHumanHttpHandler,
} from "@oscharko-dev/keiko-mcp";
import type { EdgeReason } from "./activity.js";

import {
  CHALLENGE_HEADER,
  PROOF_HEADER,
  SERVING_PROOF_PATH,
  proveServing,
} from "./serving-proof.js";

interface LoopbackOptions {
  readonly port: number;
  readonly instance: string;
  readonly page: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  readonly mcp?: ReturnType<typeof createAskHumanHttpHandler>;
  readonly readSecret: () => string;
  readonly refuse: (reason: EdgeReason) => void;
  readonly onFailure: (error: unknown, fatal: boolean) => void;
}

interface HttpExchange {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly origin: string;
}

const EDGE_HEADERS = new Set(["authorization", "cookie", "host", "referer"]);

function mcpRequest(exchange: HttpExchange, signal: AbortSignal): Request {
  const { request, origin } = exchange;
  const headers = new Headers();
  for (const [name, values] of Object.entries(request.headersDistinct)) {
    if (EDGE_HEADERS.has(name)) continue;
    for (const value of values ?? []) headers.append(name, value);
  }
  const method = request.method ?? "GET";
  const body = method === "POST" ? streamRequestBody(request) : {};
  return new Request(`${origin}/mcp`, { method, headers, signal, ...body });
}

function streamRequestBody(request: IncomingMessage): {
  readonly body: ReadableStream;
  readonly duplex: "half";
} {
  // Node's Fetch and node:stream adapters share Web Streams at runtime. Their ambient
  // declarations differ in the BYOB types even though the adapters use the default reader.
  return { body: Readable.toWeb(request) as unknown as ReadableStream, duplex: "half" };
}

function refuse(
  options: LoopbackOptions,
  response: ServerResponse,
  reason: EdgeReason,
  status: number,
): void {
  options.refuse(reason);
  response.statusCode = status;
  response.setHeader("Cache-Control", "no-store");
  response.end();
}

async function serveMcp(
  options: LoopbackOptions,
  mcp: NonNullable<LoopbackOptions["mcp"]>,
  exchange: HttpExchange,
): Promise<void> {
  const { request, response } = exchange;
  const secret = options.readSecret();
  if (!checkAskHumanBearer(request.headersDistinct.authorization ?? [], secret)) {
    refuse(options, response, "wrong-secret", 401);
    return;
  }
  const lifecycle = new AbortController();
  const close = (): void => {
    if (!response.writableFinished) lifecycle.abort();
  };
  response.once("close", close);
  try {
    const result = await mcp.fetch(mcpRequest(exchange, lifecycle.signal), secret);
    if (result.status === 413) {
      refuse(options, response, "body-too-large", 413);
      return;
    }
    response.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body === null) response.end();
    else await pipeline(Readable.fromWeb(result.body as unknown as NodeReadableStream), response);
  } finally {
    response.off("close", close);
  }
}

function replyWithServingProof(
  options: LoopbackOptions,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const proof =
    request.method === "HEAD"
      ? proveServing(options.instance, request.headersDistinct[CHALLENGE_HEADER] ?? [])
      : undefined;
  response.statusCode = proof === undefined ? 404 : 204;
  if (proof !== undefined) response.setHeader(PROOF_HEADER, proof);
  response.setHeader("Cache-Control", "no-store");
  response.end();
}

async function dispatch(
  options: LoopbackOptions,
  port: number,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const isMcp = request.url === "/mcp";
  const originRequired = !isMcp && request.method === "POST";
  const denial = checkAskHumanLoopback(
    request.headersDistinct.host ?? [],
    request.headersDistinct.origin ?? [],
    port,
    originRequired,
  );
  if (denial !== undefined) {
    refuse(options, response, denial, 403);
    return;
  }
  if (request.url === SERVING_PROOF_PATH) {
    replyWithServingProof(options, request, response);
    return;
  }
  if (isMcp && options.mcp !== undefined)
    return serveMcp(options, options.mcp, {
      request,
      response,
      origin: `http://127.0.0.1:${String(port)}`,
    });
  return options.page(request, response);
}

function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Ask Human did not bind a loopback port.");
  return address.port;
}

export async function listenOnLoopback(
  options: LoopbackOptions,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  let stopping = false;
  const handling = new Set<Promise<void>>();
  const server = createServer((request, response): void => {
    const work = dispatch(options, portOf(server), request, response).catch((error: unknown) => {
      if (!stopping) options.onFailure(error, false);
      if (response.headersSent) response.destroy();
      else {
        response.statusCode = 500;
        response.end();
      }
    });
    handling.add(work);
    void work.then(() => handling.delete(work));
  });
  const ready = once(server, "listening");
  server.listen({ host: "127.0.0.1", port: options.port });
  await ready;
  server.on("error", (error): void => {
    if (!stopping) options.onFailure(error, true);
  });
  return {
    port: portOf(server),
    close: async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await options.mcp?.close();
      await closed;
      await Promise.all(handling);
    },
  };
}
