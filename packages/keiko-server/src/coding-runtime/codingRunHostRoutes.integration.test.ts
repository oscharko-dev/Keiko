import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts";
import { deferred } from "../_support.js";
import { buildCspHeader } from "../csp.js";
import { buildRedactor } from "../deps.js";
import { createRunRegistry } from "../runs.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { UI_HOST } from "../server.js";
import { createInMemoryUiStore } from "../store/index.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import type { CodingRunEvents, CodingRunHost, CodingRunOperations } from "./codingRunHost.js";
import type {
  CodingRuntimeEventHubSubscriber,
  CodingRuntimeEventHubSubscribeResult,
} from "./codingRuntimeEventHub.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";

const RUN_ID = "run-4688008";
const SNAPSHOT: CodingWorkbenchRuntimeSnapshot = {
  schemaVersion: "1",
  runId: RUN_ID,
  state: "running",
  revision: 3,
  updatedAt: "2026-12-12T08:00:00.000Z",
  requestedMode: "supervised-coding",
  runtimeSource: "keiko-sidecar",
  modelSource: "keiko-model-gateway",
};

afterEach(() => {
  resetServerLogger();
});

async function runThroughBff(
  host: CodingRunHost,
  probe: (base: string, cookie: string) => Promise<void>,
): Promise<void> {
  const staticRoot = await mkdtemp(join(tmpdir(), "keiko-async-run-host-"));
  const store = createInMemoryUiStore();
  try {
    await writeFile(join(staticRoot, "index.html"), "<html></html>");
    const paired = createPairedBrowserFixture();
    const { server, port } = await startUiTestServer({
      staticRoot,
      csp: buildCspHeader([]),
      handlerDeps: {
        env: {},
        store,
        config: undefined,
        configPresent: false,
        evidenceStore: {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        redactor: buildRedactor({}),
        registry: createRunRegistry(),
        modelPortFactory: () => undefined,
        codingAppSessionChannel: paired.channel,
        codingRunHost: host,
      },
    });
    try {
      await probe(`http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime`, paired.cookie);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  } finally {
    store.close();
    await rm(staticRoot, { recursive: true, force: true });
  }
}

it("serves asynchronous status and snapshot reads on the existing Workbench routes", async () => {
  const getSnapshot = vi.fn((runId: string): Promise<CodingWorkbenchRuntimeSnapshot | undefined> =>
    Promise.resolve(runId === SNAPSHOT.runId ? SNAPSHOT : undefined),
  );
  const host: CodingRunHost = {
    operations: {
      status: () => Promise.resolve(SNAPSHOT),
      getSnapshot,
    } as unknown as CodingRunOperations,
    events: {
      subscribe: () => ({ ok: false, reason: "subscriber-capacity", snapshotNeeded: true }),
    },
  };
  await runThroughBff(host, async (base, cookie) => {
    const status = await fetch(`${base}/status`, { headers: { cookie } });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual(SNAPSHOT);
    const snapshot = await fetch(`${base}/runs/${String(SNAPSHOT.runId)}`, { headers: { cookie } });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toEqual(SNAPSHOT);
    const missing = await fetch(`${base}/runs/run-missing`, { headers: { cookie } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "CODING_RUNTIME_RUN_NOT_FOUND" } });
    expect((await fetch(`${base}/runs/${String(SNAPSHOT.runId)}`)).status).toBe(401);
    expect(getSnapshot.mock.calls).toEqual([[SNAPSHOT.runId], ["run-missing"]]);
  });
});

function streamingHost(subscribe: CodingRunEvents["subscribe"]): CodingRunHost {
  return {
    operations: { getSnapshot: () => Promise.resolve(SNAPSHOT) } as unknown as CodingRunOperations,
    events: { subscribe },
  };
}

it("keeps the existing reset frame after delayed subscription admission", async () => {
  const admission = deferred<CodingRuntimeEventHubSubscribeResult>();
  const subscribe = vi.fn<CodingRunEvents["subscribe"]>(() => admission.promise);
  await runThroughBff(streamingHost(subscribe), async (base, cookie) => {
    const response = await fetch(`${base}/runs/${String(SNAPSHOT.runId)}/events`, {
      headers: { cookie, "Last-Event-ID": "foreign-run:0" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    admission.resolve({ ok: false, reason: "cursor-foreign", snapshotNeeded: true });
    expect(await response.text()).toBe(
      ': open\n\nevent: reset\ndata: {"reason":"cursor-foreign","snapshotNeeded":true}\n\n',
    );
    expect(subscribe).toHaveBeenCalledWith(
      SNAPSHOT.runId,
      "foreign-run:0",
      expect.any(Object),
      expect.any(AbortSignal),
    );
  });
});

it("keeps the opened stream keyed to the admitted run after a delayed subscription", async () => {
  const admission = deferred<CodingRuntimeEventHubSubscribeResult>();
  const opened = deferred<CodingRuntimeEventHubSubscriber>();
  const detach = vi.fn();
  const host = streamingHost((_runId, _cursor, subscriber) => {
    opened.resolve(subscriber);
    return admission.promise;
  });
  await runThroughBff(host, async (base, cookie) => {
    const response = await fetch(`${base}/runs/${RUN_ID}/events`, { headers: { cookie } });
    expect(response.status).toBe(200);
    const subscriber = await opened.promise;
    admission.resolve({ ok: true, detach });
    await admission.promise;
    const event: CodingWorkbenchRuntimeSseEvent = {
      schemaVersion: "1",
      kind: "status",
      runId: RUN_ID,
      revision: 3,
      state: "running",
      cursor: `${RUN_ID}:1`,
      sequence: 1,
      occurredAt: SNAPSHOT.updatedAt,
    };
    expect(subscriber.write({ ...event, runId: "foreign-run", cursor: "foreign-run:1" })).toBe(
      false,
    );
    expect(subscriber.write(event)).toBe(true);
    subscriber.close();
    expect(await response.text()).toBe(
      `: open\n\nid: ${event.cursor}\nevent: status\ndata: ${JSON.stringify(event)}\n\n`,
    );
    expect(detach).toHaveBeenCalledOnce();
  });
});

it("cancels the admission and detaches a late subscriber after the browser disconnects", async () => {
  const log = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink: log, level: "info" }));
  const admission = deferred<CodingRuntimeEventHubSubscribeResult>();
  const entered = deferred<AbortSignal>();
  const aborted = deferred<undefined>();
  const detached = deferred<undefined>();
  const detach = vi.fn(() => {
    detached.resolve(undefined);
  });
  const subscribe = vi.fn<CodingRunEvents["subscribe"]>((_runId, _cursor, subscriber, signal) => {
    if (signal === undefined) throw new Error("missing stream cancellation signal");
    signal.addEventListener(
      "abort",
      () => {
        subscriber.close();
        aborted.resolve(undefined);
      },
      { once: true },
    );
    entered.resolve(signal);
    return admission.promise;
  });
  await runThroughBff(streamingHost(subscribe), async (base, cookie) => {
    const response = await fetch(`${base}/runs/${String(SNAPSHOT.runId)}/events`, {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    const signal = await entered.promise;
    try {
      expect(signal.aborted).toBe(false);
      await response.body?.cancel();
      await aborted.promise;
      expect(signal.aborted).toBe(true);
    } finally {
      admission.resolve({ ok: true, detach });
    }
    await detached.promise;
    expect(detach).toHaveBeenCalledOnce();
  });
  expect(log.events.find((event) => event.op === "sse.stream.closed")).toMatchObject({
    correlationId: RUN_ID,
    extra: { reason: "client-disconnected", frameCount: 1 },
  });
});
