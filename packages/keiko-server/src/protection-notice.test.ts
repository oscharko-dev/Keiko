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
import { realpathSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeEditorSettingsControl } from "./editor/settings/editorSettingsControlFactory.js";
import {
  createEditorSettingsStore,
  editorSettingsUserRecordPath,
} from "./editor/settings/editorSettingsStore.js";
import { createProtectionNoticeHandlers } from "./protection-notice.js";
import { API_ROUTES, type RouteContext, type RouteResult } from "./routes.js";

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

  it("shares the Windows information across Workbenches and restarts, independently per installation", async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "workbench-notice-"));
    const installation = (stateDir: string): UiHandlerDeps =>
      ({
        editorSettingsControl: createNodeEditorSettingsControl({ stateDir }),
        codingRuntimeHostQualified: true,
        codingRuntimePortableTarget: "windows-x64",
        openCodeGatewayReadinessRegistry: { toolProfile: "native" },
      }) as UiHandlerDeps;
    try {
      const first = createProtectionNoticeHandlers();
      const offer = (deps: UiHandlerDeps): Promise<RouteResult> =>
        first.close(put({ shown: true }), deps);
      const sink = createBufferedServerLogSink();
      const native = { ...installation(dir), activityLog: sink };
      const settings = createEditorSettingsStore({ stateDir: dir });
      settings.commitUser({ ...settings.loadUser().record, revision: 3 });
      const result = await Promise.all([offer(native), offer(native)]);
      expect(result.map((entry) => entry.body)).toEqual([{ show: true }, { show: false }]);
      const logged = sink.events.filter((entry) => entry.op === "runtime.windows-commands.notice");
      expect(logged.map((entry) => entry.extra?.notices)).toEqual([1, 0]);
      for (const entry of logged) {
        expect(entry.correlationId).toBe("corr-protection-notice");
        expectActivityLogProof(
          "runtime.windows-commands.notice.line",
          formatActivityLogProofLine(entry),
        );
      }
      const next = createProtectionNoticeHandlers();
      const restarted = installation(dir);
      const saved = settings.loadUser();
      expect(saved.state).toBe("ready");
      expect(saved.record.revision).toBe(3);
      expect(saved.record.values).toEqual({});
      settings.commitUser({ ...saved.record, revision: 4 });
      expect(await next.close(put({ shown: true }), restarted)).toMatchObject({
        body: { show: false },
      });
      expect(await offer(installation(join(dir, "another")))).toMatchObject({
        body: { show: true },
      });
      expect(first.read().body).toMatchObject({ closed: false });
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("does not overwrite damaged installation preferences to record a notice", async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "workbench-unavailable-"));
    const path = editorSettingsUserRecordPath(dir);
    try {
      writeFileSync(path, "damaged");
      const deps = {
        editorSettingsControl: createNodeEditorSettingsControl({ stateDir: dir }),
        codingRuntimeHostQualified: true,
        codingRuntimePortableTarget: "windows-x64",
        openCodeGatewayReadinessRegistry: { toolProfile: "native" },
      } as UiHandlerDeps;
      await expect(
        createProtectionNoticeHandlers().close(put({ shown: true }), deps),
      ).rejects.toThrow();
      expect(readFileSync(path, "utf8")).toBe("damaged");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it.each([
    { target: "macos-arm64", profile: "native" },
    { target: "linux-x64", profile: "native" },
    { target: "windows-x64", profile: "direct" },
  ])("leaves other hosts and profiles alone ($target/$profile)", async ({ target, profile }) => {
    const deps = {
      codingRuntimeHostQualified: true,
      codingRuntimePortableTarget: target,
      openCodeGatewayReadinessRegistry: { toolProfile: profile },
    } as UiHandlerDeps;
    const pending = createProtectionNoticeHandlers().close(put({ shown: true }), deps);
    await expect(pending).resolves.toMatchObject({ status: 200, body: { show: false } });
  });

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

it("shares the installation marker between a connected tracked MCP server and Coding", async () => {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "notice-mcp-"));
  try {
    const handlers = createProtectionNoticeHandlers();
    const settings = createNodeEditorSettingsControl({ stateDir });
    const deps = {
      editorSettingsControl: settings,
      mcpConnections: { inspect: () => [{ state: "connected", windowsTracked: true }] },
      activityLog: createBufferedServerLogSink(),
    } as unknown as UiHandlerDeps;
    expect(await handlers.close(put({ shown: true, mcp: true }), deps)).toMatchObject({
      body: { show: true },
    });
    expect(await handlers.close(put({ shown: true, mcp: true }), deps)).toMatchObject({
      body: { show: false },
    });
    expect(await settings.claimWindowsCommandsNotice?.()).toBe(false);
  } finally {
    rmSync(stateDir, { force: true, recursive: true });
  }
});
