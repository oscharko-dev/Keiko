// ADR-0141 (#4673): a stream a paired browser opened lives only as long as that exact session. These
// pins run the real ingress, the real session registry and the real SSE writers.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createRunRegistry } from "./runs.js";
import { UI_HOST } from "./server.js";
import { CORRELATION_RESPONSE_HEADER } from "./correlation.js";
import { openSseResponse } from "./sse.js";
import { bindRequestStreamAuthority, SSE_AUTHORITY_WATCH_INTERVAL_MS } from "./sse-write.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";

function handlerDeps(channel: UiHandlerDeps["codingAppSessionChannel"]): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    codingAppSessionChannel: channel,
  };
}

interface OpenStream {
  readonly response: IncomingMessage;
  readonly ended: Promise<number>;
}

function openStream(
  port: number,
  path: string,
  cookie: string,
  headers: Record<string, string> = {},
): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: UI_HOST,
        port,
        path,
        headers: { Cookie: cookie, Accept: "text/event-stream", ...headers },
      },
      (response) => {
        const opened = Date.now();
        const ended = new Promise<number>((settle) => {
          const done = (): void => {
            settle(Date.now() - opened);
          };
          response.on("close", done);
          response.on("error", done);
        });
        response.resume();
        resolve({ response, ended });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

afterEach(() => {
  resetServerLogger();
});

describe("browser-session-bound event streams (ADR-0141)", () => {
  it("ends an open run event stream once its browser session is signed out", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { channel, cookie } = createPairedBrowserFixture();
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-sse-authority-")));
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: handlerDeps(channel),
    });
    try {
      const stream = await openStream(port, "/api/runs/events", cookie);
      expect(stream.response.statusCode).toBe(200);
      channel.signOut(cookie.slice(cookie.indexOf("=") + 1));
      const elapsed = await stream.ended;
      expect(elapsed).toBeLessThan(SSE_AUTHORITY_WATCH_INTERVAL_MS * 5);
      await expect
        .poll(() => sink.events.find((event) => event.op === "sse.stream.closed")?.extra)
        .toMatchObject({ reason: "authority-ended" });
      // The ended session opens nothing new.
      const again = await fetch(`http://${UI_HOST}:${String(port)}/api/runs/events`, {
        headers: { Cookie: cookie },
      });
      expect(again.status).toBe(401);
    } finally {
      await closeUiTestServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ends a stream at its session's idle expiry without the stream renewing it", async () => {
    let now = 0;
    const { channel, cookie } = createPairedBrowserFixture({ now: () => now, idleTtlMs: 60_000 });
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-sse-authority-")));
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: handlerDeps(channel),
    });
    try {
      const stream = await openStream(port, "/api/runs/events", cookie);
      expect(stream.response.statusCode).toBe(200);
      now = 60_000;
      await stream.ended;
      expect(stream.response.complete).toBe(false);
    } finally {
      await closeUiTestServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ends a stream admitted on a rotated proof while the successor proof connects", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { channel, cookie } = createPairedBrowserFixture();
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-sse-authority-")));
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: handlerDeps(channel),
    });
    try {
      const stream = await openStream(port, "/api/runs/events", cookie);
      expect(stream.response.statusCode).toBe(200);
      const rotated = channel.rotate(cookie.slice(cookie.indexOf("=") + 1));
      if (!rotated.rotated) throw new Error("expected the idle proof to rotate");
      await stream.ended;
      await expect
        .poll(() => sink.events.find((event) => event.op === "sse.stream.closed")?.extra)
        .toMatchObject({ reason: "authority-ended" });
      const successor = await openStream(
        port,
        "/api/runs/events",
        `${cookie.slice(0, cookie.indexOf("="))}=${rotated.cookieToken}`,
      );
      expect(successor.response.statusCode).toBe(200);
      successor.response.destroy();
    } finally {
      await closeUiTestServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the request correlation on a stream its session ended before any frame", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const correlationId = "4673aaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    let live = true;
    const server = createServer((req, res) => {
      res.setHeader(CORRELATION_RESPONSE_HEADER, correlationId);
      bindRequestStreamAuthority(req, () => live);
      openSseResponse(res, { openFrame: false });
    });
    await new Promise<void>((ready) => server.listen(0, UI_HOST, ready));
    try {
      const { port } = server.address() as AddressInfo;
      const stream = await openStream(port, "/stream", "unused=1");
      live = false;
      await stream.ended;
      await expect
        .poll(() => sink.events.find((event) => event.op === "sse.stream.closed"))
        .toMatchObject({ correlationId, extra: { reason: "authority-ended", frameCount: 0 } });
    } finally {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
    }
  });
});
