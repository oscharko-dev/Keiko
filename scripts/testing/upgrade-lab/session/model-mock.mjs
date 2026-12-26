// Upgrade lab (#4956), shared session helpers: the deterministic loopback model.
//
// Every answer comes from the e2e suites' model mock (tests/e2e/support/model-mock-server.mjs),
// started unchanged as a child process. A small loopback front in this file adds only what a person's
// gateway setup and model check need from a real gateway and that mock does not offer: the model list
// (`GET /v1/models`), and the readiness tool call (`report_readiness` with `{"status":"ok"}`, then a
// plain answer once the tool result comes back). It answers only requests that carry the seeded
// token, as a gateway does. It counts the chat requests, so a bench can prove that a restored model
// was not asked again, and the chat requests that carry a marker text (an attachment's), so a bench
// can prove that a stored attachment still reaches the model. It keeps no request bodies.
//
// The mock imports the built server's prompt constants, so the checkout must be built.
import { spawn as nodeSpawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { URL, fileURLToPath } from "node:url";
import { reserveLoopbackPort } from "../../../lib/smoke-browser-pairing.mjs";
import { BenchError } from "./bench-error.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const MODEL_MOCK_SCRIPT = join(REPO_ROOT, "tests", "e2e", "support", "model-mock-server.mjs");
export const CHAT_MODEL_ID = "e2e-chat-model";
const EMBEDDING_MODEL_ID = "text-embedding-3-small";
export const READINESS_TOOL = "report_readiness";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const READY_TIMEOUT_MS = 30_000;
const POLL_MS = 100;
const HEALTH_TIMEOUT_MS = 5_000;

/** The answer the front gives itself, or undefined when the mock answers. Pure, for the tests. */
export function frontAnswer(method, pathname, rawBody) {
  if (method === "GET" && pathname.endsWith("/models")) {
    return {
      kind: "json",
      body: {
        object: "list",
        data: [CHAT_MODEL_ID, EMBEDDING_MODEL_ID].map((id) => ({
          id,
          object: "model",
          owned_by: "upgrade-lab",
        })),
      },
    };
  }
  if (method !== "POST" || !pathname.endsWith("/chat/completions")) return undefined;
  const request = parseJson(rawBody);
  if (!offersReadinessTool(request)) return undefined;
  const messages = Array.isArray(request.messages) ? request.messages : [];
  if (messages.at(-1)?.role === "tool") return undefined;
  return { kind: "tool-call", stream: request.stream === true };
}

function parseJson(raw) {
  try {
    const value = JSON.parse(raw || "{}");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function offersReadinessTool(request) {
  return (
    Array.isArray(request.tools) &&
    request.tools.some((tool) => tool?.function?.name === READINESS_TOOL)
  );
}

const TOOL_CALL = Object.freeze({
  id: "call_upgrade_lab_readiness",
  type: "function",
  function: { name: READINESS_TOOL, arguments: JSON.stringify({ status: "ok" }) },
});

function completionFrame(delta, finishReason) {
  const choice = { index: 0, delta, finish_reason: finishReason ?? null };
  return `data: ${JSON.stringify({ id: "chatcmpl-lab", object: "chat.completion.chunk", created: 0, model: CHAT_MODEL_ID, choices: [choice] })}\n\n`;
}

function writeToolCall(response, stream) {
  const usage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 };
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: "chatcmpl-lab",
        object: "chat.completion",
        created: 0,
        model: CHAT_MODEL_ID,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: null, tool_calls: [TOOL_CALL] },
            finish_reason: "tool_calls",
          },
        ],
        usage,
      }),
    );
    return;
  }
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  response.write(
    completionFrame({ role: "assistant", content: null, tool_calls: [{ index: 0, ...TOOL_CALL }] }),
  );
  response.write(completionFrame({}, "tool_calls"));
  response.write(
    `data: ${JSON.stringify({ id: "chatcmpl-lab", object: "chat.completion.chunk", created: 0, model: CHAT_MODEL_ID, choices: [], usage })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function forward(request, response, body, mockPort) {
  const upstream = httpRequest(
    {
      host: "127.0.0.1",
      port: mockPort,
      method: request.method,
      path: request.url,
      headers: { ...request.headers, host: `127.0.0.1:${String(mockPort)}` },
    },
    (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    },
  );
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  upstream.end(body);
}

/** Whether `request` carries `Bearer <token>`; without a token every request is accepted. */
function authorized(headers, token) {
  return token === undefined || headers.authorization === `Bearer ${token}`;
}

function count(counts, pathname, body, marker) {
  if (!pathname.endsWith("/chat/completions")) return;
  counts.chat += 1;
  if (marker !== undefined && body.includes(marker)) counts.marked += 1;
}

function createFront(mockPort, counts, { token, marker }) {
  return createServer((request, response) => {
    void readBody(request).then(
      (body) => {
        if (!authorized(request.headers, token)) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "invalid token" } }));
          return;
        }
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        count(counts, pathname, body, marker);
        const answer = frontAnswer(request.method, pathname, body.toString("utf8"));
        if (answer?.kind === "json") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(answer.body));
        } else if (answer?.kind === "tool-call") {
          counts.readiness += 1;
          writeToolCall(response, answer.stream);
        } else {
          forward(request, response, body, mockPort);
        }
      },
      () => {
        response.writeHead(413);
        response.end();
      },
    );
  });
}

async function healthy(origin, fetchImpl) {
  try {
    const response = await fetchImpl(`${origin}/healthz`);
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

// Every mock process that has not exited, from its spawn on: an interrupted run kills them even
// before the mock's start has returned.
const LIVE_MOCKS = new Set();

/** Kills every mock process that has not exited; returns how many. */
export function killMockProcesses() {
  const live = [...LIVE_MOCKS];
  LIVE_MOCKS.clear();
  for (const child of live) child.kill();
  return live.length;
}

async function startMockProcess(spawn, port, fetchImpl) {
  const child = spawn(process.execPath, [MODEL_MOCK_SCRIPT], {
    env: { PATH: process.env.PATH ?? "", KEIKO_E2E_MODEL_PORT: String(port) },
    stdio: "ignore",
    windowsHide: true,
  });
  LIVE_MOCKS.add(child);
  let exited = false;
  const gone = new Promise((resolveExit) => {
    const ended = () => {
      exited = true;
      LIVE_MOCKS.delete(child);
      resolveExit();
    };
    child.once("exit", ended);
    child.once("error", ended);
  });
  const origin = `http://127.0.0.1:${String(port)}`;
  for (let waited = 0; waited < READY_TIMEOUT_MS && !exited; waited += POLL_MS) {
    if (await healthy(origin, fetchImpl)) return { child, gone, exited: () => exited }; // NOSONAR typescript:S9382 -- a poll
    await delay(POLL_MS); // NOSONAR typescript:S9382 -- a poll is sequential
  }
  child.kill();
  throw new BenchError("start", "the model mock did not become ready");
}

/**
 * Starts the mock and its front (on `port`, default any free one). Returns
 * `{ baseUrl, origin, port, chatRequests(), readinessRequests(), markedRequests(), alive(), stop() }`;
 * `baseUrl` ends in `/v1` and is what a person enters as the gateway's Base URL. With `token`, the
 * front answers only requests that carry it. `readinessRequests()` counts the model readiness
 * checks Keiko started (the requests that offer the readiness tool), `markedRequests()` the chat
 * requests whose body holds `marker`.
 */
export async function startModelMock({
  port: frontPort = 0,
  spawn = nodeSpawn,
  reservePort = reserveLoopbackPort,
  fetchImpl = (url) =>
    globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(HEALTH_TIMEOUT_MS) }),
  token,
  marker,
} = {}) {
  const mockPort = await reservePort();
  const mock = await startMockProcess(spawn, mockPort, fetchImpl);
  const counts = { chat: 0, readiness: 0, marked: 0 };
  const front = createFront(mockPort, counts, { token, marker });
  try {
    front.listen(frontPort, "127.0.0.1");
    await once(front, "listening");
  } catch (error) {
    mock.child.kill();
    await mock.gone;
    throw new BenchError("start", "the model mock front could not listen", { cause: error });
  }
  const { port } = front.address();
  const origin = `http://127.0.0.1:${String(port)}`;
  return {
    origin,
    port,
    baseUrl: `${origin}/v1`,
    chatRequests: () => counts.chat,
    readinessRequests: () => counts.readiness,
    markedRequests: () => counts.marked,
    alive: () => !mock.exited(),
    stop: async () => {
      front.closeAllConnections();
      await new Promise((resolveClose) => front.close(() => resolveClose()));
      mock.child.kill();
      await mock.gone;
    },
  };
}
