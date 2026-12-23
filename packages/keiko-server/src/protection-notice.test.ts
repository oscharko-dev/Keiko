import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import type { UiHandlerDeps } from "./deps.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createProtectionNoticeHandlers } from "./protection-notice.js";
import { API_ROUTES, type RouteContext } from "./routes.js";

const PATTERN = "/api/coding-workbench/protection-notice";
const DEPS = {} as UiHandlerDeps;

function put(body: unknown): RouteContext {
  const req = Readable.from([
    Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
  ]) as unknown as IncomingMessage;
  Object.assign(req, { method: "PUT", headers: { "content-type": "application/json" } });
  return {
    req,
    res: {} as RouteContext["res"],
    params: {},
    url: new URL(`http://127.0.0.1${PATTERN}`),
    correlationId: "corr-protection-notice",
  };
}

describe("the notice about a run without its process guard (#4931)", () => {
  afterEach(resetServerLogger);

  it("stays open until a person closes it, then stays closed for every later reader", async () => {
    const start = createProtectionNoticeHandlers();
    expect(start.read()).toMatchObject({ status: 200, body: { closed: false } });
    expect(await start.close(put({ closed: true }), DEPS)).toMatchObject({
      status: 200,
      body: { closed: true },
    });
    expect(start.read()).toMatchObject({
      body: { closed: true },
      headers: { "Cache-Control": "no-store" },
    });
  });

  it("shows again after Keiko is started again", async () => {
    const first = createProtectionNoticeHandlers();
    const closed = await first.close(put({ closed: true }), DEPS);
    expect(first.read().body).toEqual(closed.body);
    const next = createProtectionNoticeHandlers().read();
    expect(next).toMatchObject({ body: { closed: false } });
    // The page tells the two starts apart, so a late close never counts for the next one.
    expect((next.body as { start: string }).start).not.toBe(
      (closed.body as { start: string }).start,
    );
  });

  it("refuses anything but a close and keeps the notice open", async () => {
    const start = createProtectionNoticeHandlers();
    const forged = { status: 200, body: { closed: true }, headers: { "x-forged": "1" } };
    for (const body of [{}, { closed: false }, { closed: "true" }, [], "{not json", forged]) {
      const refused = await start.close(put(body), DEPS);
      expect(refused).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
      expect(refused.headers).toBeUndefined();
    }
    expect((await start.close(put({ closed: true, pad: "x".repeat(1_000) }), DEPS)).status).toBe(
      413,
    );
    expect(start.read()).toMatchObject({ body: { closed: false } });
  });

  it("serves one shared state from the route table", async () => {
    const route = (method: string): (typeof API_ROUTES)[number] => {
      const found = API_ROUTES.find(
        (entry) => entry.method === method && entry.pattern === PATTERN,
      );
      if (found === undefined) throw new Error(`missing route ${method} ${PATTERN}`);
      return found;
    };
    await route("PUT").handler(put({ closed: true }), DEPS);
    expect(await route("GET").handler(put({}), DEPS)).toMatchObject({ body: { closed: true } });
  });

  it("records each close as a registered, body-free activity line", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const start = createProtectionNoticeHandlers();
    await start.close(put({ closed: true }), DEPS);
    await start.close(put({ closed: true }), DEPS);
    const lines = sink.events.filter((event) => event.op === "runtime.process-guard.notice-closed");
    expect(lines.map((line) => [line.correlationId, line.extra?.outcome])).toEqual([
      ["corr-protection-notice", "closed"],
      ["corr-protection-notice", "already-closed"],
    ]);
    for (const line of lines)
      expectActivityLogProof(
        "runtime.process-guard.notice-closed.line",
        formatActivityLogProofLine(line),
      );
  });
});
