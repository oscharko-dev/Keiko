import { createPairedBrowserFixture } from "../coding-app-session/_support.js";
// Issue #1388 — /api/containers/* route integration tests. A FakeContainerRunnerManager replaces the
// real spawn-backed manager so these tests never run a real container. The createUiServer fixture
// mirrors command-runner-routes.test.ts so the CSRF guard, host-check, and SSE framer run live.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import type { Server, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ContainerCapabilityResponse,
  ContainerRunnerEvent,
  ContainerRunResult,
  ContainerTaskCatalog,
} from "@oscharko-dev/keiko-contracts";
import { buildCspHeader } from "../csp.js";
import { buildRedactor, createInMemoryUiStore, type UiHandlerDeps } from "../index.js";
import { createRunRegistry } from "../runs.js";
import { createUiServer, UI_HOST } from "../server.js";
import { ContainerRunnerError } from "./containerRunner-errors.js";
import { openContainerSseStream } from "./containerRoutes.js";
import { SSE_STALLED_READER_TIMEOUT_MS, type SseBackpressureSignal } from "../sse-write.js";
import type {
  ContainerRunInput,
  ContainerRunnerEventEmitter,
  ContainerRunnerManager,
} from "./containerRunner.js";

interface FakeOptions {
  readonly anyAvailable?: boolean;
  readonly result?: Partial<ContainerRunResult>;
  readonly abortReturns?: boolean;
}

const PILOT_ID = "container-pilot:diagnostic";

class FakeContainerRunnerManager implements ContainerRunnerManager {
  public readonly executed: ContainerRunInput[] = [];
  public readonly aborted: string[] = [];
  private readonly subscribers = new Set<ContainerRunnerEventEmitter>();
  private readonly opts: FakeOptions;
  private nextId = 1;

  public constructor(opts: FakeOptions = {}) {
    this.opts = opts;
  }

  private get available(): boolean {
    return this.opts.anyAvailable ?? true;
  }

  public readonly capability = (): Promise<ContainerCapabilityResponse> =>
    Promise.resolve({
      schemaVersion: "1",
      generatedAtMs: 1,
      deadlineMs: 4_000,
      engines: [
        this.available
          ? { engine: "docker", state: "available", version: "24.0.7" }
          : { engine: "docker", state: "missing", unavailableReason: "executable-not-found" },
      ],
      anyAvailable: this.available,
    });

  public readonly listCatalog = (projectId: string): Promise<ContainerTaskCatalog> =>
    Promise.resolve({
      schemaVersion: "1",
      projectId,
      engineAvailable: this.available,
      tasks: this.available
        ? [
            {
              id: PILOT_ID,
              kind: "diagnostic",
              label: "pilot",
              image: "docker.io/library/alpine:3.20",
              args: ["sh", "-c", "echo ok"],
              engine: "docker",
            },
          ]
        : [],
    });

  public readonly execute = (input: ContainerRunInput): Promise<ContainerRunResult> => {
    if (!this.available) {
      return Promise.reject(new ContainerRunnerError("CONTAINER_ENGINE_UNAVAILABLE", "No engine."));
    }
    this.executed.push(input);
    const runId = `run-${String(this.nextId++)}`;
    this.emit({ kind: "run-started", runId, payload: { taskId: input.taskId } });
    return Promise.resolve({
      schemaVersion: "1",
      runId,
      taskId: input.taskId,
      kind: "diagnostic",
      engine: "docker",
      exitCode: 0,
      durationMs: 1,
      truncated: false,
      timedOut: false,
      failureReason: "none",
      stdout: "ok",
      stderr: "",
      ...this.opts.result,
    });
  };

  public readonly abort = (runId: string): boolean => {
    this.aborted.push(runId);
    return this.opts.abortReturns ?? true;
  };

  public readonly subscribe = (listener: ContainerRunnerEventEmitter): (() => void) => {
    this.subscribers.add(listener);
    return (): void => {
      this.subscribers.delete(listener);
    };
  };

  public readonly inFlightCount = (): number => 0;

  public emitExternal(event: ContainerRunnerEvent): void {
    this.emit(event);
  }

  private emit(event: ContainerRunnerEvent): void {
    for (const listener of [...this.subscribers]) {
      listener(event);
    }
  }
}

let server: Server;
let staticRoot: string;
let workspaceRoot: string;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
let deps: UiHandlerDeps;
let containerRunner: FakeContainerRunnerManager;
let store: ReturnType<typeof createInMemoryUiStore>;

async function listen(srv: Server): Promise<number> {
  await new Promise<void>((resolve) => srv.listen(0, UI_HOST, resolve));
  return (srv.address() as AddressInfo).port;
}

async function closeServer(srv: Server = server): Promise<void> {
  await new Promise<void>((resolve) => {
    srv.close(() => {
      resolve();
    });
  });
}

async function buildServer(handlerDeps: UiHandlerDeps): Promise<{ server: Server; port: number }> {
  const pairedDeps = { ...handlerDeps, codingAppSessionChannel: browser.channel };
  const probe = createUiServer({
    staticRoot,
    csp: buildCspHeader([]),
    port: 0,
    handlerDeps: pairedDeps,
  });
  const chosenPort = await listen(probe);
  await closeServer(probe);
  const next = createUiServer({
    staticRoot,
    csp: buildCspHeader([]),
    port: chosenPort,
    handlerDeps: pairedDeps,
  });
  await new Promise<void>((resolve) => next.listen(chosenPort, UI_HOST, resolve));
  return { server: next, port: chosenPort };
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function csrfHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
}

function baseDeps(): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: {
      put: (): string => "",
      list: (): readonly string[] => [],
      get: (): string | undefined => undefined,
      delete: (): void => undefined,
    },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: (): undefined => undefined,
    store,
    containerRunner,
  };
}

async function rebuild(override: Partial<UiHandlerDeps> = {}): Promise<void> {
  await closeServer();
  deps = { ...baseDeps(), ...override };
  const built = await buildServer(deps);
  server = built.server;
  port = built.port;
}

beforeEach(async () => {
  browser = createPairedBrowserFixture();
  staticRoot = await mkdtemp(join(tmpdir(), "keiko-ctr-routes-"));
  workspaceRoot = await mkdtemp(join(tmpdir(), "keiko-ctr-ws-"));
  store = createInMemoryUiStore();
  store.createProject(workspaceRoot, "fixture");
  containerRunner = new FakeContainerRunnerManager();
  deps = baseDeps();
  const built = await buildServer(deps);
  server = built.server;
  port = built.port;
});

afterEach(async () => {
  await closeServer();
  store.close();
  await rm(staticRoot, { recursive: true, force: true });
  await rm(workspaceRoot, { recursive: true, force: true });
});

describe("GET /api/containers/capability", () => {
  it("returns the probe response for a registered root", async () => {
    const res = await browser.fetch(
      `${baseUrl()}/api/containers/capability?root=${encodeURIComponent(workspaceRoot)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ContainerCapabilityResponse;
    expect(body.anyAvailable).toBe(true);
  });

  it("returns 403 WORKSPACE_NOT_REGISTERED for an unregistered root", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/capability?root=/not/registered`);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("WORKSPACE_NOT_REGISTERED");
  });

  it("allows a host-level probe with no root (capability is host-level)", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/capability`);
    expect(res.status).toBe(200);
  });

  it("returns 503 when the container runner is not configured", async () => {
    await rebuild({ containerRunner: undefined });
    const res = await browser.fetch(`${baseUrl()}/api/containers/capability`);
    expect(res.status).toBe(503);
  });
});

describe("GET /api/containers/catalog", () => {
  it("lists tasks when an engine is available", async () => {
    const res = await browser.fetch(
      `${baseUrl()}/api/containers/catalog?projectId=${encodeURIComponent(workspaceRoot)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ContainerTaskCatalog;
    expect(body.tasks.map((task) => task.id)).toContain(PILOT_ID);
  });

  it("returns 503 CONTAINER_ENGINE_UNAVAILABLE when no engine is available", async () => {
    containerRunner = new FakeContainerRunnerManager({ anyAvailable: false });
    await rebuild({ containerRunner });
    const res = await browser.fetch(
      `${baseUrl()}/api/containers/catalog?projectId=${encodeURIComponent(workspaceRoot)}`,
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("CONTAINER_ENGINE_UNAVAILABLE");
  });

  it("requires a projectId query parameter", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/catalog`);
    expect(res.status).toBe(400);
  });

  it("KEIKO-0783: returns 403 WORKSPACE_NOT_REGISTERED for an unregistered projectId", async () => {
    // Mirror handleContainerCapability's registered-project check: an unregistered path must not
    // reach guard.listCatalog.
    const res = await browser.fetch(
      `${baseUrl()}/api/containers/catalog?projectId=${encodeURIComponent("/not/a/registered/project")}`,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("WORKSPACE_NOT_REGISTERED");
  });
});

describe("POST /api/containers/runs", () => {
  it("runs a task and returns the structured result", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ projectId: workspaceRoot, taskId: PILOT_ID }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ContainerRunResult;
    expect(body.failureReason).toBe("none");
    expect(containerRunner.executed[0]?.taskId).toBe(PILOT_ID);
  });

  it("applies Layer-2 redaction to stdout/stderr", async () => {
    containerRunner = new FakeContainerRunnerManager({ result: { stdout: "tok=SECRET-VALUE" } });
    await rebuild({
      containerRunner,
      redactor: (value: unknown): unknown =>
        typeof value === "string" ? value.replace("SECRET-VALUE", "[REDACTED]") : value,
    });
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ projectId: workspaceRoot, taskId: PILOT_ID }),
    });
    const body = (await res.json()) as ContainerRunResult;
    expect(body.stdout).toBe("tok=[REDACTED]");
  });

  it("rejects without the CSRF header", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: workspaceRoot, taskId: PILOT_ID }),
    });
    expect(res.status).toBe(403);
  });

  it("rejects an invalid request body with 400", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ projectId: workspaceRoot }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects an unknown task id with 404", async () => {
    containerRunner = new (class extends FakeContainerRunnerManager {
      public override readonly execute = (): Promise<ContainerRunResult> =>
        Promise.reject(new ContainerRunnerError("TASK_NOT_FOUND", "unknown"));
    })();
    await rebuild({ containerRunner });
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ projectId: workspaceRoot, taskId: "nope" }),
    });
    expect(res.status).toBe(404);
  });

  it("rejects an oversized body with 413", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ projectId: workspaceRoot, taskId: "x".repeat(20_000) }),
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("returns 503 on an engine-unavailable governance failure", async () => {
    containerRunner = new FakeContainerRunnerManager({ anyAvailable: false });
    await rebuild({ containerRunner });
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ projectId: workspaceRoot, taskId: PILOT_ID }),
    });
    expect(res.status).toBe(503);
  });
});

describe("DELETE /api/containers/runs/:runId", () => {
  it("cancels a known in-flight run", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs/run-1`, {
      method: "DELETE",
      headers: csrfHeaders(),
    });
    expect(res.status).toBe(200);
    expect(containerRunner.aborted).toContain("run-1");
  });

  it("returns 404 for an unknown run", async () => {
    containerRunner = new FakeContainerRunnerManager({ abortReturns: false });
    await rebuild({ containerRunner });
    const res = await browser.fetch(`${baseUrl()}/api/containers/runs/run-x`, {
      method: "DELETE",
      headers: csrfHeaders(),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("RUN_NOT_FOUND");
  });
});

describe("GET /api/containers/events", () => {
  it("opens an SSE stream and frames events as container:<kind>, redacted", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/containers/events`, {
      headers: { Accept: "text/event-stream" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")?.startsWith("text/event-stream")).toBe(true);
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    setTimeout(() => {
      containerRunner.emitExternal({
        kind: "run-completed",
        runId: "run-99",
        payload: { note: "SECRET-VALUE" },
      });
    }, 30);
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const { value } = (await reader?.read()) ?? { value: undefined };
      if (value !== undefined) chunks.push(decoder.decode(value));
      if (chunks.join("").includes("container:run-completed")) break;
    }
    void reader?.cancel();
    const stream = chunks.join("");
    expect(stream).toContain("event: ready");
    expect(stream).toContain("event: container:run-completed");
    expect(stream).toContain('"runId":"run-99"');
  });
});

// Backpressure path (GEN-DUP-NEAR-005): the SSE writer now flows through the shared writeSseFrame
// helper. When res.write() returns false the per-connection AbortController is aborted (which
// unsubscribes from the manager) and the socket is destroyed exactly once, and the optional
// onBackpressure observer is fired exactly once before the destroy.
interface FakeSseRes {
  res: ServerResponse;
  readonly writes: string[];
  destroyCount: number;
  destroyed: boolean;
  ended: boolean;
  writeReturns: boolean;
  readonly emitClose: () => void;
  readonly emitDrain: () => void;
}

function makeFakeSseRes(): FakeSseRes {
  const writes: string[] = [];
  const emitter = new EventEmitter();
  const state: FakeSseRes = {
    res: undefined as unknown as ServerResponse,
    writes,
    destroyCount: 0,
    destroyed: false,
    ended: false,
    writeReturns: true,
    emitClose: (): void => {
      emitter.emit("close");
    },
    emitDrain: (): void => {
      emitter.emit("drain");
    },
  };
  const res = {
    get destroyed(): boolean {
      return state.destroyed;
    },
    get writableEnded(): boolean {
      return state.ended;
    },
    writeHead(): ServerResponse {
      return res as unknown as ServerResponse;
    },
    write(chunk: string): boolean {
      writes.push(chunk);
      return state.writeReturns;
    },
    end(): ServerResponse {
      state.ended = true;
      return res as unknown as ServerResponse;
    },
    // Like a real response: destroying marks it destroyed and fires `close`, which is what the
    // route's own close handler unsubscribes on.
    destroy(): void {
      state.destroyCount += 1;
      state.destroyed = true;
      emitter.emit("close");
    },
    on(event: string, listener: (...args: unknown[]) => void): ServerResponse {
      emitter.on(event, listener);
      return res as unknown as ServerResponse;
    },
    once(event: string, listener: (...args: unknown[]) => void): ServerResponse {
      emitter.once(event, listener);
      return res as unknown as ServerResponse;
    },
    off(event: string, listener: (...args: unknown[]) => void): ServerResponse {
      emitter.off(event, listener);
      return res as unknown as ServerResponse;
    },
    emit(event: string): boolean {
      return emitter.emit(event);
    },
  };
  state.res = res as unknown as ServerResponse;
  return state;
}

describe("openContainerSseStream backpressure", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("destroys once and signals when the reader stalls on the ready frame itself", () => {
    vi.useFakeTimers();
    const fake = makeFakeSseRes();
    const manager = new FakeContainerRunnerManager();
    const signals: SseBackpressureSignal[] = [];
    fake.writeReturns = false;
    openContainerSseStream(
      fake.res,
      manager,
      (value) => value,
      (signal) => {
        signals.push(signal);
      },
    );

    expect(fake.writes).toHaveLength(1);
    expect(fake.destroyCount).toBe(0);
    expect(signals).toHaveLength(0);

    vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS - 1);
    expect(fake.destroyCount).toBe(0);
    expect(signals).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(fake.destroyCount).toBe(1);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.accepted).toBe(false);
    // The stall bound aborted the stream before any event: nothing further is written or destroyed.
    const writesAfterKill = fake.writes.length;
    manager.emitExternal({ kind: "run-completed", runId: "run-bp", payload: { note: "x" } });
    expect(fake.writes).toHaveLength(writesAfterKill);
    expect(fake.destroyCount).toBe(1);
  });

  it("aborts, unsubscribes, destroys once, and signals when the reader stalls after res.write returns false", () => {
    vi.useFakeTimers();
    const fake = makeFakeSseRes();
    const manager = new FakeContainerRunnerManager();
    const signals: SseBackpressureSignal[] = [];
    openContainerSseStream(
      fake.res,
      manager,
      (value) => value,
      (signal) => {
        signals.push(signal);
      },
    );
    // The client took the ready frame and goes slow only once events flow, so the first EVENT frame
    // is the queued one. A stalled ready frame has its own case.
    expect(fake.writes).toHaveLength(1);
    fake.writeReturns = false;

    manager.emitExternal({ kind: "run-completed", runId: "run-bp", payload: { note: "x" } });

    // The frame is queued, not dropped, and nothing is torn down yet.
    expect(fake.writes).toHaveLength(2);
    expect(fake.writes[1]).toContain("run-completed");
    expect(fake.destroyCount).toBe(0);
    expect(signals).toHaveLength(0);

    vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS - 1);
    expect(fake.destroyCount).toBe(0);
    expect(signals).toHaveLength(0);

    // The socket is destroyed once and the observer fired exactly once.
    vi.advanceTimersByTime(1);
    expect(fake.destroyCount).toBe(1);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.accepted).toBe(false);
    expect(signals[0]?.frameBytes).toBeGreaterThan(0);

    // The abort unsubscribed from the manager, so a second event produces no further work.
    const writesAfterKill = fake.writes.length;
    manager.emitExternal({ kind: "run-started", runId: "run-bp", payload: { taskId: "t" } });
    expect(fake.writes).toHaveLength(writesAfterKill);
    expect(fake.destroyCount).toBe(1);
    expect(signals).toHaveLength(1);

    // res.on("close") firing after an abort-driven unsubscribe must not double-unsubscribe/throw.
    expect(() => {
      fake.emitClose();
    }).not.toThrow();
  });

  it("keeps the stream open and subscribed when a false write is followed by drain", () => {
    vi.useFakeTimers();
    const fake = makeFakeSseRes();
    const manager = new FakeContainerRunnerManager();
    const signals: SseBackpressureSignal[] = [];
    openContainerSseStream(
      fake.res,
      manager,
      (value) => value,
      (signal) => {
        signals.push(signal);
      },
    );
    fake.writeReturns = false;
    manager.emitExternal({ kind: "run-completed", runId: "run-drain", payload: { note: "x" } });

    fake.emitDrain();
    fake.writeReturns = true;
    vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS * 2);

    expect(fake.destroyCount).toBe(0);
    expect(signals).toHaveLength(0);
    const writesBefore = fake.writes.length;
    manager.emitExternal({ kind: "run-started", runId: "run-drain", payload: { taskId: "t" } });
    expect(fake.writes).toHaveLength(writesBefore + 1);
    expect(fake.destroyCount).toBe(0);
  });

  it("keeps the normal write path intact when res.write returns true", () => {
    const fake = makeFakeSseRes();
    const manager = new FakeContainerRunnerManager();
    const signals: SseBackpressureSignal[] = [];
    openContainerSseStream(
      fake.res,
      manager,
      (value) => value,
      (signal) => {
        signals.push(signal);
      },
    );

    manager.emitExternal({ kind: "run-completed", runId: "run-ok", payload: { note: "x" } });

    expect(fake.destroyCount).toBe(0);
    expect(signals).toHaveLength(0);
    expect(fake.writes.join("")).toContain("container:run-completed");
  });
});

// GEN-PERF-FANOUT-001 — with K windows subscribed to the same manager, one emitted event
// must be redacted+serialized once, not once per subscriber. Fails on the pre-fix code
// (writeContainerEvent ran the redactor per connection).
describe("openContainerSseStream fan-out serialization", () => {
  it("redacts one event once across two subscribed streams", () => {
    const manager = new FakeContainerRunnerManager();
    const calls = { count: 0 };
    const redactor = (value: unknown): unknown => {
      calls.count += 1;
      return value;
    };
    const first = makeFakeSseRes();
    const second = makeFakeSseRes();
    openContainerSseStream(first.res, manager, redactor);
    openContainerSseStream(second.res, manager, redactor);

    manager.emitExternal({ kind: "run-started", runId: "run-shared", payload: { taskId: "t" } });

    expect(calls.count).toBe(1);
    expect(first.writes.join("")).toContain("container:run-started");
    expect(second.writes.join("")).toContain("container:run-started");

    manager.emitExternal({ kind: "run-completed", runId: "run-shared", payload: { note: "x" } });
    expect(calls.count).toBe(2);
  });
});
