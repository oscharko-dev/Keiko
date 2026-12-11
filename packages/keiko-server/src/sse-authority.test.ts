// ADR-0141 (#4673): a stream a paired browser opened lives only as long as that exact session. These
// pins run the real ingress, the real session registry and the real SSE writers.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createRunRegistry } from "./runs.js";
import { UI_HOST } from "./server.js";
import { SSE_AUTHORITY_WATCH_INTERVAL_MS } from "./sse-write.js";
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

function openStream(port: number, path: string, cookie: string): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: UI_HOST, port, path, headers: { Cookie: cookie, Accept: "text/event-stream" } },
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
});
