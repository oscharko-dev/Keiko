import { IncomingMessage, Server, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { OPERATOR_CAPABILITY_HEADER } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { afterEach, expect, it, vi } from "vitest";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { BFF_INTERNAL_DISPATCH_HEADER } from "../bff-internal-dispatch.js";
import type { UiHandlerDeps } from "../deps.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { MCP_RELAY_CAPABILITY_HEADER } from "../mcp/mcpCredentialRelay.js";
import { createRunRegistry } from "../runs.js";
import type { RuntimeLoopbackHandler } from "../runtime-loopback.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import type { AskHumanTurn } from "./product.js";

const contract = "@oscharko-dev/keiko-contracts/runtime/ask-human";
const origin = "http://127.0.0.1:0";
const requests = "/api/mcp/ask-human/requests";
const turn: AskHumanTurn = {
  surface: "workbench",
  scopeId: "workbench-conversation",
  runId: "run-fixture",
  correlationId: "turn-fixture",
};
const question = {
  kind: "needs_source",
  question: "What version is in the private guide?",
  why: "The workspace has an older revision.",
  reference: "Internal version guide",
};
const information = "The version in the private guide is 8.";
const relayCapability = "r".repeat(43);
const decisions = ["send", "refuse", "dismiss", "stop-asking"] as const;
const settingsPath = "/api/mcp/ask-human/settings";

afterEach(() => {
  vi.doUnmock("@oscharko-dev/keiko-contracts/runtime/ask-human");
  resetServerLogger();
});

async function build(
  enabled: boolean,
  sessionTime?: Parameters<typeof createPairedBrowserFixture>[0],
): Promise<{
  server: Server;
  runtime: Server;
  deps: UiHandlerDeps;
  cookie: string;
  activityLog: ReturnType<typeof createBufferedServerLogSink>;
  diagnostics: ServerDiagnosticRecord[];
  product: ReturnType<typeof import("./product.js").productAskHuman>;
}> {
  vi.resetModules();
  vi.doMock(contract, async (load) => ({
    ...(await load<typeof import("@oscharko-dev/keiko-contracts/runtime/ask-human")>()),
    ASK_HUMAN_PRODUCT_ENABLED: enabled,
  }));
  const { buildRedactor } = await import("../deps.js");
  const { createUiServer } = await import("../server.js");
  const { createServerLogger, setServerLogger } = await import("../observability/index.js");
  const { createInMemoryUiStore } = await import("../store/db.js");
  const { productAskHuman } = await import("./product.js");
  const { channel, cookie } = createPairedBrowserFixture(sessionTime);
  const store = createInMemoryUiStore();
  const activityLog = createBufferedServerLogSink();
  const diagnostics: ServerDiagnosticRecord[] = [];
  setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
  const deps: UiHandlerDeps = {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    codingAppSessionChannel: channel,
    store,
    activityLog,
    diagnostics: {
      record: (record): void => {
        diagnostics.push(record);
      },
    },
  };
  const runtime = new Server();
  const server = createUiServer({
    staticRoot: process.cwd(),
    csp: "default-src 'none'",
    port: 0,
    handlerDeps: deps,
    activityLog,
    runtimeLoopback: {
      port: 0,
      server: runtime,
      attach: (handler: RuntimeLoopbackHandler): void => {
        runtime.on("request", handler);
      },
      close: () => Promise.resolve(),
    },
  });
  return {
    server,
    runtime,
    deps,
    cookie,
    activityLog,
    diagnostics,
    product: productAskHuman(deps),
  };
}

interface RequestOptions {
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  readonly beforeBody?: () => void;
}

function send(
  server: Server,
  method: "GET" | "POST" | "PUT",
  path: string,
  options: RequestOptions = {},
): Promise<{ status: number; body: unknown }> {
  const req = new IncomingMessage(new Socket());
  req.url = path;
  req.method = method;
  req.headers = {
    host: new URL(origin).host,
    origin,
    "content-type": "application/json",
    "x-keiko-csrf": "1",
    "x-keiko-correlation-id": "browser-fixture",
    ...options.headers,
  };
  const res = new ServerResponse(req);
  return new Promise((resolve) => {
    vi.spyOn(res, "end").mockImplementation((chunk: unknown) => {
      const body: unknown = JSON.parse(String(chunk));
      resolve({ status: res.statusCode, body });
      res.emit("close");
      return res;
    });
    req.once("resume", () => {
      options.beforeBody?.();
      req.push(Buffer.from(JSON.stringify(options.body ?? {})));
      req.push(null);
    });
    server.emit("request", req, res);
  });
}

function listPath(scopeId = turn.scopeId): string {
  return `${requests}/${turn.surface}/${scopeId}`;
}

function decisionPath(
  requestId: string,
  decision: (typeof decisions)[number],
  surface = turn.surface,
): string {
  return `${requests}/${surface}/${requestId}/${decision}`;
}

type TestProduct = NonNullable<Awaited<ReturnType<typeof build>>["product"]>;

async function openRequest(product: TestProduct, current = turn): Promise<string> {
  const request = await product.ask(current, question);
  if (request.status !== "pending") throw new Error("Expected a pending request.");
  return request.requestId;
}

function establishedProduct(product: TestProduct | undefined): TestProduct {
  if (product === undefined) throw new Error("Expected the on product.");
  return product;
}

it("exposes none of the product routes with the switch off", async () => {
  const { server, deps, cookie, product } = await build(false);
  try {
    expect(product).toBeUndefined();
    expect(await send(server, "GET", settingsPath, { headers: { cookie } })).toMatchObject({
      status: 404,
    });
    expect(
      await send(server, "PUT", settingsPath, { headers: { cookie }, body: { enabled: false } }),
    ).toMatchObject({ status: 404 });
    expect(await send(server, "GET", listPath(), { headers: { cookie } })).toMatchObject({
      status: 404,
    });
    for (const decision of decisions) {
      const result = await send(server, "POST", decisionPath("request-fixture", decision), {
        headers: { cookie },
      });
      expect([decision, result.status]).toEqual([decision, 404]);
    }
  } finally {
    deps.store.close();
  }
});

function ingressVariants(cookie: string): readonly (readonly [string, RequestOptions, number])[] {
  return [
    ["no browser authority", {}, 401],
    ["run bearer", { headers: { authorization: "Bearer run-fixture" } }, 401],
    [
      "repository Basic credential on a paired browser",
      {
        headers: {
          cookie,
          authorization: `Basic ${Buffer.from("run:fixture").toString("base64")}`,
        },
      },
      401,
    ],
    [
      "run bearer on a paired browser",
      { headers: { cookie, authorization: "Bearer run-fixture" } },
      401,
    ],
    ["relay capability", { headers: { [MCP_RELAY_CAPABILITY_HEADER]: relayCapability } }, 401],
    [
      "relay header on a paired browser",
      { headers: { cookie, [MCP_RELAY_CAPABILITY_HEADER]: relayCapability } },
      403,
    ],
    [
      "Windows loopback relay authority",
      {
        headers: {
          host: "127.0.0.1:1",
          origin: undefined,
          [MCP_RELAY_CAPABILITY_HEADER]: relayCapability,
        },
      },
      403,
    ],
    [
      "operator header on a paired browser",
      { headers: { cookie, [OPERATOR_CAPABILITY_HEADER]: "operator-fixture" } },
      403,
    ],
    [
      "internal dispatch header on a paired browser",
      { headers: { cookie, [BFF_INTERNAL_DISPATCH_HEADER]: "dispatch-fixture" } },
      403,
    ],
    [
      "another site on a paired browser",
      { headers: { cookie, "sec-fetch-site": "cross-site" } },
      403,
    ],
    [
      "another loopback origin on a paired browser",
      { headers: { cookie, origin: "http://localhost:0" } },
      403,
    ],
  ];
}

it("refuses every run ingress across all request routes and still delivers the person's information", async () => {
  const { server, runtime, deps, cookie, product: service, activityLog } = await build(true);
  try {
    const product = establishedProduct(service);
    const requestId = await openRequest(product);
    const routes = [
      { method: "GET", path: listPath() },
      { method: "POST", path: `${requests}/${turn.surface}/${requestId}/draft` },
      ...decisions.map((decision) => ({
        method: "POST" as const,
        path: decisionPath(requestId, decision),
      })),
    ] as const;
    for (const { method, path } of routes) {
      for (const [label, opts, status] of ingressVariants(cookie)) {
        expect([method, path, label, (await send(server, method, path, opts)).status]).toEqual([
          method,
          path,
          label,
          status,
        ]);
      }
      expect((await send(runtime, method, path, { headers: { cookie } })).status).toBe(404);
    }
    expect(
      (await send(server, "GET", listPath(), { headers: { cookie, origin: undefined } })).body,
    ).toMatchObject({
      cards: [{ requestId, state: "open" }],
    });
    const answered = await send(server, "POST", decisionPath(requestId, "send"), {
      headers: { cookie },
      body: { scopeId: turn.scopeId, text: information },
    });
    expect(answered).toEqual({ status: 200, body: { accepted: true } });
    expect(await product.status(turn, requestId)).toMatchObject({
      resumed: true,
      result: { status: "answered", answer: { text: information }, authority: "none" },
    });
    expect(await product.status(turn, requestId)).toMatchObject({ resumed: false });
    const listed = await send(server, "GET", listPath(), { headers: { cookie } });
    expect(listed.body).toMatchObject({ cards: [{ requestId, state: "sent" }] });
    expect(JSON.stringify(listed.body)).not.toContain(information);
    const lines = activityLog.events.filter((event) => event.op === "ask-human.request");
    expect(lines).toMatchObject([
      { correlationId: turn.correlationId, extra: { phase: "requested", requestId } },
      { correlationId: "browser-fixture", extra: { phase: "answered", requestId } },
      { correlationId: turn.correlationId, extra: { phase: "resumed", requestId } },
    ]);
    expect(JSON.stringify(lines)).not.toContain(information);
    expect(JSON.stringify(lines)).not.toContain(question.question);
  } finally {
    deps.store.close();
  }
});

it.each([
  { decision: "refuse", state: "refused", status: "declined" },
  { decision: "dismiss", state: "dismissed", status: "dismissed" },
  { decision: "stop-asking", state: "stopped", status: "declined" },
] as const)("records $decision only for the open request", async ({ decision, state, status }) => {
  const { server, deps, cookie, product: service } = await build(true);
  try {
    const product = establishedProduct(service);
    const requestId = await openRequest(product);
    const otherScope = { ...turn, runId: "other-run", scopeId: "other-window" };
    const otherId = await openRequest(product, otherScope);
    const path = decisionPath(requestId, decision);
    expect(
      await send(server, "POST", path, { headers: { cookie, origin: undefined } }),
    ).toMatchObject({ status: 403 });
    expect(
      await send(server, "POST", path, {
        headers: { cookie },
        body: { scopeId: turn.scopeId, text: information },
      }),
    ).toMatchObject({ status: 400 });
    expect(
      await send(server, "POST", path, { headers: { cookie }, body: { scopeId: turn.scopeId } }),
    ).toMatchObject({
      status: 200,
    });
    expect(
      await send(server, "POST", path, { headers: { cookie }, body: { scopeId: turn.scopeId } }),
    ).toMatchObject({
      status: 409,
    });
    expect(await product.status(turn, requestId)).toMatchObject({
      resumed: true,
      result: { status },
    });
    expect(await send(server, "GET", listPath(), { headers: { cookie } })).toMatchObject({
      body: { cards: [{ requestId, state }] },
    });
    expect(
      await send(server, "GET", listPath(otherScope.scopeId), { headers: { cookie } }),
    ).toMatchObject({ body: { cards: [{ requestId: otherId, state: "open" }] } });
    if (decision === "stop-asking") {
      expect(
        await product.ask(turn, { ...question, question: "What is the document date?" }),
      ).toMatchObject({ status: "declined", reason: "stopped_asking" });
    }
  } finally {
    deps.store.close();
  }
});

it("refuses the answer if the paired session is rotated during the upload", async () => {
  const { server, deps, cookie, product } = await build(true);
  try {
    const requestId = await openRequest(establishedProduct(product));
    const result = await send(server, "POST", decisionPath(requestId, "send"), {
      headers: { cookie },
      body: { scopeId: turn.scopeId, text: information },
      beforeBody: () => {
        deps.codingAppSessionChannel?.rotate(cookie.slice(cookie.indexOf("=") + 1));
      },
    });
    expect(result.status).toBe(403);
    expect(await product?.status(turn, requestId)).toMatchObject({ result: { status: "pending" } });
  } finally {
    deps.store.close();
  }
});

it("keeps passive Ask Human reads from renewing the paired browser", async () => {
  let now = 1_000;
  const { server, deps, cookie } = await build(true, { now: () => now, idleTtlMs: 1_000 });
  try {
    now = 1_999;
    expect(await send(server, "GET", listPath(), { headers: { cookie } })).toMatchObject({
      status: 200,
    });
    now = 2_000;
    expect(await send(server, "GET", listPath(), { headers: { cookie } })).toMatchObject({
      status: 401,
    });
  } finally {
    deps.store.close();
  }
});

it("checks the paired browser at the database write after the owner's reads", async () => {
  let now = 1_000;
  const {
    server,
    deps,
    cookie,
    product: service,
    activityLog,
  } = await build(true, { now: () => now, idleTtlMs: 1_000 });
  try {
    const product = establishedProduct(service);
    const requestId = await openRequest(product);
    const readRun = product.store.readRun;
    vi.spyOn(product.store, "readRun").mockImplementation(async (key) => {
      const state = await readRun(key);
      now = 5_000;
      return state;
    });
    expect(
      await send(server, "POST", decisionPath(requestId, "send"), {
        headers: { cookie },
        body: { scopeId: turn.scopeId, text: information },
      }),
    ).toMatchObject({ status: 403 });
    expect(await product.status(turn, requestId)).toMatchObject({ result: { status: "pending" } });
    expect(activityLog.events.filter((line) => line.op === "ask-human.request")).toMatchObject([
      { extra: { phase: "requested" } },
      { extra: { phase: "response-refused", refusal: "authority_lost" } },
    ]);
  } finally {
    deps.store.close();
  }
});

it.each(["unknown", "settled", "invalid"] as const)(
  "conceals a %s response outcome when authority expires during the owner's read",
  async (state) => {
    let now = 1_000;
    const {
      server,
      deps,
      cookie,
      product: service,
    } = await build(true, {
      now: () => now,
      idleTtlMs: 1_000,
    });
    const product = establishedProduct(service);
    try {
      const requestId = await openRequest(product);
      if (state === "settled") {
        expect(
          await product.respond({ ...turn, requestId }, { action: "decline" }, () => true),
        ).toEqual({ accepted: true });
      }
      const observed = vi.fn();
      product.observe(observed);
      const readRequest = product.store.readRequest;
      vi.spyOn(product.store, "readRequest").mockImplementation(async (id) => {
        const record = await readRequest(id);
        now = 5_000;
        return record;
      });
      const id = state === "unknown" ? "unknown-fixture" : requestId;
      const result = await send(server, "POST", decisionPath(id, "send"), {
        headers: { cookie },
        body: { scopeId: turn.scopeId, text: state === "invalid" ? "" : information },
      });
      expect(result).toMatchObject({ status: 403, body: { error: { code: "DENIED" } } });
      expect(observed).not.toHaveBeenCalled();
    } finally {
      deps.store.close();
    }
  },
);

it("cuts a pasted app-session proof before it can enter the model or the database", async () => {
  const { server, deps, cookie, product: service, activityLog } = await build(true);
  try {
    const product = establishedProduct(service);
    const requestId = await openRequest(product);
    const proof = cookie.slice(cookie.indexOf("=") + 1);
    const answer = await send(server, "POST", decisionPath(requestId, "send"), {
      headers: { cookie },
      body: { scopeId: turn.scopeId, text: `${information}\n${proof}` },
    });
    expect(answer.status).toBe(200);
    const { result } = await product.status(turn, requestId);
    if (result.status !== "answered") throw new Error("Expected the person's information.");
    expect(result.answer.text).toContain(information);
    for (const examined of [
      answer,
      result,
      await product.store.readRequest(requestId),
      activityLog.events,
    ]) {
      expect(JSON.stringify(examined).includes(proof)).toBe(false);
    }
  } finally {
    deps.store.close();
  }
});

it.each(["list", "send"] as const)(
  "conceals late $0 storage failures after session expiry",
  async (action) => {
    let now = 1_000;
    const {
      server,
      deps,
      cookie,
      diagnostics,
      product: service,
    } = await build(true, {
      now: () => now,
      idleTtlMs: 1_000,
    });
    try {
      const product = establishedProduct(service);
      const requestId = await openRequest(product);
      const fail = (): Promise<never> => Promise.reject(new Error("Synthetic snapshot failure"));
      const read =
        action === "list"
          ? vi.spyOn(product.store, "cards")
          : vi.spyOn(product.store, "readRequest");
      const request = (): Promise<{ status: number; body: unknown }> =>
        action === "list"
          ? send(server, "GET", listPath(), { headers: { cookie } })
          : send(server, "POST", decisionPath(requestId, "send"), {
              headers: { cookie },
              body: { scopeId: turn.scopeId, text: information },
            });
      read.mockImplementation(fail);
      expect(await request()).toMatchObject({
        status: 500,
        body: { error: { code: "INTERNAL", correlationId: "browser-fixture" } },
      });
      read.mockImplementation(() => {
        now = 5_000;
        return fail();
      });
      expect(await request()).toMatchObject({ status: 403, body: { error: { code: "DENIED" } } });
      expect(diagnostics).toMatchObject([
        { correlationId: "browser-fixture", source: "server.top-level-catch" },
        { correlationId: "browser-fixture", source: "ask-human.routes" },
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain(information);
    } finally {
      deps.store.close();
    }
  },
);

it("the paired person can disable new Ask Human offers and still answer the open card", async () => {
  const { server, deps, cookie, product, activityLog } = await build(true);
  try {
    const active = establishedProduct(product);
    const requestId = await openRequest(active);
    expect(await send(server, "GET", settingsPath, { headers: { cookie } })).toEqual({
      status: 200,
      body: { enabled: true },
    });
    for (const [label, options] of ingressVariants(cookie)) {
      const result = await send(server, "PUT", settingsPath, {
        ...options,
        body: { enabled: false },
      });
      expect([label, result.status]).not.toEqual([label, 200]);
    }
    expect(
      await send(server, "PUT", settingsPath, { headers: { cookie }, body: { enabled: false } }),
    ).toEqual({
      status: 200,
      body: { enabled: false },
    });
    expect(active.isEnabled()).toBe(false);
    expect(
      await send(server, "POST", decisionPath(requestId, "send"), {
        headers: { cookie },
        body: { scopeId: turn.scopeId, text: information },
      }),
    ).toEqual({ status: 200, body: { accepted: true } });
    expect(activityLog.events.filter(({ op }) => op === "ask-human.settings")).toMatchObject([
      {
        correlationId: "browser-fixture",
        extra: { enabled: false },
      },
    ]);
  } finally {
    deps.store.close();
  }
});

it("discloses saved text only to the paired person reading that interrupted card", async () => {
  const { server, deps, cookie, product: service, activityLog } = await build(true);
  try {
    const product = establishedProduct(service);
    const requestId = await openRequest(product);
    const target = `${requests}/${turn.surface}/${requestId}/draft`;
    const post = (step: string, scopeId = turn.scopeId): ReturnType<typeof send> =>
      send(server, "POST", target, {
        headers: { cookie },
        body: {
          step,
          scopeId,
          ...(step === "read" ? {} : { edition: "33333333-aaaa-4444-bbbb-aaaaaaaabbbb" }),
        },
      });
    expect((await post("read")).status).toBe(404);
    await send(server, "POST", decisionPath(requestId, "send"), {
      headers: { cookie },
      body: { scopeId: turn.scopeId, text: information },
    });
    expect((await post("draft")).status).toBe(404);
    // Simulate the cold owner on the original connection.
    for (const request of product.store.interrupted())
      await product.endRun({ ...turn, runId: request.runId });
    expect(
      JSON.stringify((await send(server, "GET", listPath(), { headers: { cookie } })).body),
    ).not.toContain(information);
    expect((await post("read", "different")).status).toBe(404);
    expect((await post("read")).body).toEqual({ information });
    for (const extra of [
      {},
      { edition: "invalid" },
      { edition: "33333333-aaaa-4444-bbbb-aaaaaaaabbbb", text: "injected" },
    ]) {
      const rejected = await send(server, "POST", target, {
        headers: { cookie },
        body: { step: "draft", scopeId: turn.scopeId, ...extra },
      });
      expect(rejected.status).toBe(404);
    }
    expect((await post("draft")).status).toBe(200);
    expect((await post("draft")).status).toBe(404);
    expect((await post("sent")).status).toBe(200);
    expect((await post("read")).body).toEqual({ information });
    expect(JSON.stringify(activityLog.events)).not.toContain(information);
  } finally {
    deps.store.close();
  }
});

it("never launches an unobserved interruption sweep on a settings read", async () => {
  const { server, deps, cookie, product: service } = await build(true);
  try {
    const product = establishedProduct(service);
    const capture = vi.spyOn(product.store, "interrupted").mockImplementation(() => {
      throw new Error("Synthetic database failure.");
    });
    await send(server, "GET", settingsPath, { headers: { cookie } });
    expect(capture).not.toHaveBeenCalled();
    const restarted = await import("./product.js");
    const fresh = restarted.productAskHuman({
      ...deps,
      store: { ...deps.store, askHuman: { ...product.store } },
    });
    expect(fresh?.isEnabled()).toBe(true);
    expect(capture).not.toHaveBeenCalled();
    await expect(fresh?.closeInterrupted()).rejects.toThrow("Synthetic database failure.");
    await expect(fresh?.ask(turn, question)).rejects.toThrow("Synthetic database failure.");
  } finally {
    deps.store.close();
  }
});

it("lists an admitted Workbench request under its conversation across runs, history and forks", async () => {
  const { server, deps, cookie, product: service } = await build(true);
  try {
    const product = establishedProduct(service);
    const { workbenchAskHumanTurn } = await import("./workbench-run.js");
    const context = { taskId: "coding-workbench-local-repo" };
    const conversation = "workbench-conversation";
    const fork = "fork-conversation";
    const admitted = new Map<string, string>();
    const history = { taskOfRun: vi.fn((id: string): string | undefined => admitted.get(id)) };
    const cards = async (scopeId: string): Promise<unknown> =>
      (await send(server, "GET", listPath(scopeId), { headers: { cookie } })).body;
    const observed = vi.fn();
    product.observe(observed);
    const firstTurn = workbenchAskHumanTurn("first-run", history);
    expect(history.taskOfRun).not.toHaveBeenCalled();
    admitted.set("first-run", conversation);
    const first = await openRequest(product, firstTurn);
    admitted.set("next-run", conversation);
    admitted.set("fork-run", fork);
    expect(await cards(conversation)).toMatchObject({
      cards: [{ requestId: first, runId: "first-run" }],
    });
    const next = await openRequest(product, workbenchAskHumanTurn("next-run", history));
    const branch = await openRequest(product, workbenchAskHumanTurn("fork-run", history));
    expect(await cards(conversation)).toMatchObject({
      cards: [{ requestId: first }, { requestId: next }],
    });
    expect(await cards(fork)).toMatchObject({ cards: [{ requestId: branch }] });
    expect(observed).toHaveBeenNthCalledWith(1, { surface: "workbench", scopeId: conversation });
    expect(observed).toHaveBeenNthCalledWith(2, { surface: "workbench", scopeId: conversation });
    expect(observed).toHaveBeenNthCalledWith(3, { surface: "workbench", scopeId: fork });
    expect(await cards(context.taskId)).toEqual({ cards: [] });
    expect(await product.status({ ...firstTurn, scopeId: fork }, first)).toMatchObject({
      resumed: false,
      result: { status: "unknown_request" },
    });
    expect(() => workbenchAskHumanTurn("orphan-run", history).scopeId).toThrow();
    expect(
      (
        await send(server, "POST", decisionPath(first, "send"), {
          headers: { cookie },
          body: { scopeId: conversation, text: information },
        })
      ).status,
    ).toBe(200);
    expect(await product.status(firstTurn, first)).toMatchObject({
      resumed: true,
      result: { status: "answered" },
    });
    expect(await product.store.cards({ surface: "workbench", scopeId: fork })).toMatchObject([
      { requestId: branch, state: "open" },
    ]);
  } finally {
    deps.store.close();
  }
});

it.each(["chat", "workbench"] as const)(
  "rejects a paired %s decision in another conversation even with the request id",
  async (surface) => {
    const live = { ...turn, surface, scopeId: surface === "chat" ? "chat-original" : turn.scopeId };
    const { server, deps, cookie, product: service } = await build(true);
    try {
      const product = establishedProduct(service);
      const requestId = await openRequest(product, live);
      const alien = surface === "chat" ? "workbench" : "chat";
      const other = await send(server, "POST", decisionPath(requestId, "send", alien), {
        headers: { cookie },
        body: { scopeId: live.scopeId, text: information },
      });
      expect(other.status).toBe(404);
      for (const step of decisions) {
        const body = {
          scopeId: "fork-conversation",
          ...(step === "send" ? { text: information } : {}),
        };
        expect(
          (
            await send(server, "POST", decisionPath(requestId, step, surface), {
              headers: { cookie },
              body,
            })
          ).status,
        ).toBe(404);
      }
      expect(await product.status(live, requestId)).toMatchObject({
        result: { status: "pending" },
      });
      const accepted = await send(server, "POST", decisionPath(requestId, "send", surface), {
        headers: { cookie },
        body: { scopeId: live.scopeId, text: information },
      });
      expect(accepted.status).toBe(200);
    } finally {
      deps.store.close();
    }
  },
);
