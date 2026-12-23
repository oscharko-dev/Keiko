/* eslint-disable @typescript-eslint/explicit-function-return-type -- Integration fixtures are contextually typed. */
// Parallel Coding Workbenches (owner decision 2026-12-12), through the assembled BFF: two
// Workbenches, each on its own workspace binding and its own qualified runtime, run overlapping
// tasks. Each run is minted for its own workspace only, dispatched to its own runtime only and read
// back through its own Workbench; stopping one leaves the other running. Every run's task stays held
// open (its runtime never answers) until it is stopped, so the overlap is deterministic.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { buildCspHeader } from "../csp.js";
import type { UiHandlerDeps } from "../deps.js";
import { UI_HOST } from "../server.js";
import { createInMemoryUiStore } from "../store/index.js";
import { runMigrations } from "../store/schema.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import { WORKBENCH_STREAM_MULTIPLEX_PATH } from "../workbench-stream-multiplex.js";
import { createCodingRuntimeControlPlane } from "./codingRuntimeControlPlane.js";
import { createCodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import {
  createProductionCodingRuntimeHost,
  type CodingRuntimeTaskOutcome,
  type QualifiedProductionCodingRuntime,
} from "./productionCodingRuntimeHost.js";

const servers: Server[] = [];
const roots: string[] = [];
const databases: DatabaseSync[] = [];
const sessionCleanups: (() => void)[] = [];

afterEach(async () => {
  const opened = servers.splice(0);
  for (const server of opened) server.closeAllConnections();
  await Promise.all(
    opened.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
  for (const cleanup of sessionCleanups.splice(0)) cleanup();
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** One Workbench's runtime: it records what it was asked and holds every task until stopped. */
interface SlotRuntime {
  readonly runtime: QualifiedProductionCodingRuntime;
  readonly calls: string[];
}

/** The capability a run's sidecar presents; valid only while the run is live in its own runtime. */
function runCapability(runId: string): string {
  return `capability-${runId}`;
}

function slotRuntime(managedRoot: string): SlotRuntime {
  const calls: string[] = [];
  const completions = new Map<string, (outcome: CodingRuntimeTaskOutcome) => void>();
  const live = new Set<string>();
  const authenticate = (
    capability: string,
  ):
    | { readonly ok: false }
    | { readonly ok: true; readonly binding: { readonly runId: string } } => {
    const runId = [...live].find((candidate) => runCapability(candidate) === capability);
    return runId === undefined ? { ok: false } : { ok: true, binding: { runId } };
  };
  const runtime: QualifiedProductionCodingRuntime = {
    runtimeCapabilityAuthenticator: { authenticate },
    toolFacadeBridge: {
      resolve: () => ({
        requestDeadlineMs: 5_000,
        handle: ({ headers }) => {
          const bearer = headers.get("authorization")?.slice("Bearer ".length) ?? "";
          const outcome = authenticate(bearer);
          if (!outcome.ok) return Promise.resolve({ status: 401, body: "{}" });
          calls.push(`tool:${outcome.binding.runId}`);
          return Promise.resolve({ status: 200, body: JSON.stringify({ workspace: managedRoot }) });
        },
      }),
    },
    createManager: (onRuntimeEvent) => ({
      start: (request) => {
        calls.push(`ready:${request.runId}`);
        return { ok: true, runId: request.runId, status: "ready" };
      },
      issueApproval: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
      pause: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
      resume: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
      stop: (runId) => {
        calls.push(`reaped:${runId}`);
        live.delete(runId);
        completions.get(runId)?.("cancelled");
        onRuntimeEvent({
          schemaVersion: "1",
          eventId: `stopped-${runId}`,
          runId,
          occurredAt: "2026-12-12T00:00:00.000Z",
          kind: "runtime-stopped",
          runtimeSource: "codex-cli-adapter",
          modelSource: "chatgpt-codex-subscription-profile",
          effectiveMode: "governed-assist",
          health: "stopped",
        });
        return Promise.resolve({ ok: true, status: "stopped" });
      },
      takeover: () => Promise.resolve({ ok: true, status: "stopped" }),
      reconcile: () => Promise.resolve({ ok: true, status: "stopped" }),
      health: () => ({ status: "stopped" }),
      releaseApprovalReview: () => undefined,
      pendingApprovalReview: () => undefined,
      result: () => undefined,
    }),
    mintLaunch: {
      resolve: (input) => {
        // A Workbench's authority is minted for its own workspace binding only.
        if (input.workspaceRoot !== managedRoot) throw new Error("authority mint rejected");
        calls.push(`mint:${input.requestId}`);
        return launch(managedRoot);
      },
    },
    approvalAuthority: {
      issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
    },
    taskDispatcher: {
      dispatch: (request) => {
        calls.push(`dispatch:${request.runId}`);
        live.add(request.runId);
        const completion = new Promise<CodingRuntimeTaskOutcome>((resolve) => {
          completions.set(request.runId, resolve);
        });
        return Promise.resolve({ ok: true, completion });
      },
      abort: (request) => {
        calls.push(`aborted:${request.runId}`);
        completions.get(request.runId)?.("cancelled");
        return Promise.resolve(true);
      },
    },
    cancellationRegistry: { signalFor: () => undefined },
  };
  return { runtime, calls };
}

function workbenchDeps(
  db: DatabaseSync,
  slot: number,
  binding: { readonly repositoryRoot: string; readonly managedRoot: string },
  runtime: QualifiedProductionCodingRuntime,
): Partial<UiHandlerDeps> {
  const evidenceBodies = new Map<string, string>();
  const host = createProductionCodingRuntimeHost({ resolve: () => runtime });
  if (host === undefined) throw new Error("expected qualified runtime host");
  const control = createCodingRuntimeControlPlane({
    snapshots: createCodingRuntimeSnapshotStore(db, slot),
    evidence: createCodingRuntimeEvidenceAggregator({
      put: (id, body) => (evidenceBodies.set(id, body), id),
      get: (id) => evidenceBodies.get(id),
      list: () => [],
      delete: (id) => void evidenceBodies.delete(id),
    }),
    workspaceLifecycle: {
      getActive: () => ({
        instance: {
          workspaceId: `workspace-${String(slot)}`,
          repositoryRoot: binding.repositoryRoot,
        },
        binding: { activeRoot: binding.managedRoot },
      }),
    } as never,
    serverPrincipal: () => "local-operator",
    runtimeHost: host,
    workbenchSlot: slot,
  });
  return {
    codingRuntimeOrchestrator: control.orchestrator,
    codingRuntimeEventHub: control.eventHub,
    codingRuntimeHostQualified: control.runtimeHostQualified,
    codingRuntimeSnapshotStore: createCodingRuntimeSnapshotStore(db, slot),
    ...(control.runtimeCapabilityAuthenticator === undefined
      ? {}
      : { runtimeCapabilityAuthenticator: control.runtimeCapabilityAuthenticator }),
    ...(control.toolFacadeBridge === undefined
      ? {}
      : { toolFacadeBridge: control.toolFacadeBridge }),
  };
}

async function startTwoWorkbenches(): Promise<{
  readonly port: number;
  readonly cookie: string;
  readonly first: SlotRuntime;
  readonly second: SlotRuntime;
  readonly hubs: readonly NonNullable<UiHandlerDeps["codingRuntimeEventHub"]>[];
}> {
  const staticRoot = await mkdtemp(join(tmpdir(), "keiko-runtime-bff-parallel-"));
  roots.push(staticRoot);
  await writeFile(join(staticRoot, "index.html"), "<html></html>", "utf8");
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  runMigrations(db);
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("expected paired app session");
  sessionCleanups.push(() => {
    channel.signOut(paired.cookieToken);
  });
  const first = slotRuntime("/managed/workspace-a");
  const second = slotRuntime("/managed/workspace-b");
  const shared = { env: {}, store: createInMemoryUiStore(), codingAppSessionChannel: channel };
  const slot0 = {
    ...shared,
    ...workbenchDeps(
      db,
      0,
      { repositoryRoot: "/repository-a", managedRoot: "/managed/workspace-a" },
      first.runtime,
    ),
  } as UiHandlerDeps;
  const slot1 = {
    ...shared,
    ...workbenchDeps(
      db,
      1,
      { repositoryRoot: "/repository-b", managedRoot: "/managed/workspace-b" },
      second.runtime,
    ),
  } as UiHandlerDeps;
  const workbenchSelection = (slot: number): UiHandlerDeps | undefined =>
    slot === 1 ? slot1 : undefined;
  const slots = [slot0, slot1];
  const slotAuthenticators = slots.map((slot) => slot.runtimeCapabilityAuthenticator);
  const slotBridges = new Map(slots.map((slot) => [slot, slot.toolFacadeBridge]));
  const ownerOfRun = (runId: string): UiHandlerDeps | undefined => {
    const index = slots.findIndex(
      (candidate, slot) => candidate.codingRuntimeSnapshotStore?.workbenchSlotOf?.(runId) === slot,
    );
    return index < 0 ? undefined : slots[index];
  };
  const resolveCodingRun: NonNullable<UiHandlerDeps["resolveCodingRun"]> = (runId) => {
    const owner = ownerOfRun(runId);
    if (
      owner?.codingRuntimeOrchestrator === undefined ||
      owner.codingRuntimeEventHub === undefined
    ) {
      return undefined;
    }
    const record = owner.codingRuntimeSnapshotStore?.get(runId);
    if (record === undefined) return undefined;
    const eventHub = owner.codingRuntimeEventHub;
    return {
      host: {
        operations: owner.codingRuntimeOrchestrator,
        events: {
          subscribe: (id, cursor, subscriber) => eventHub.subscribe(id, cursor, subscriber),
        },
      },
      orchestrator: owner.codingRuntimeOrchestrator,
      record,
    };
  };
  const runtimeCapabilityAuthenticator: NonNullable<
    UiHandlerDeps["runtimeCapabilityAuthenticator"]
  > = {
    authenticate: (capability, audience) => {
      for (const authenticator of slotAuthenticators) {
        const result = authenticator?.authenticate(capability, audience);
        if (typeof result === "object" && result !== null && "ok" in result && result.ok === true) {
          return result;
        }
      }
      return { ok: false };
    },
  };
  const toolFacadeBridge: NonNullable<UiHandlerDeps["toolFacadeBridge"]> = {
    resolve: (runId) => {
      const owner = runId === undefined ? undefined : ownerOfRun(runId);
      return owner === undefined ? undefined : slotBridges.get(owner)?.resolve(runId);
    },
  };
  Object.assign(slot0, {
    workbenchSelection,
    resolveCodingRun,
    runtimeCapabilityAuthenticator,
    toolFacadeBridge,
  });
  Object.assign(slot1, {
    workbenchSelection,
    resolveCodingRun,
    runtimeCapabilityAuthenticator,
    toolFacadeBridge,
  });
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: slot0,
  });
  servers.push(started.server);
  return {
    port: started.port,
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
    first,
    second,
    hubs: [slot0, slot1].flatMap((deps) =>
      deps.codingRuntimeEventHub === undefined ? [] : [deps.codingRuntimeEventHub],
    ),
  };
}

function runtimeUrl(port: number, path: string): string {
  return `http://${UI_HOST}:${String(port)}/api/coding-workbench/runtime${path}`;
}

function mutate(
  port: number,
  path: string,
  body: unknown,
  cookie: string,
  slot?: number,
): Promise<Response> {
  return fetch(runtimeUrl(port, path), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Keiko-CSRF": "1",
      Origin: `http://${UI_HOST}:${String(port)}`,
      cookie,
      ...(slot === undefined ? {} : { [WORKBENCH_SLOT_HEADER]: String(slot) }),
    },
    body: JSON.stringify(body),
  });
}

async function start(
  port: number,
  cookie: string,
  requestId: string,
  repositoryRoot: string,
  slot?: number,
): Promise<{ readonly runId: string; readonly state: string }> {
  const response = await mutate(
    port,
    "/runs",
    {
      requestId,
      taskIntent: "private task",
      requestedMode: "governed-assist",
      expectedWorkspace: { root: repositoryRoot },
    },
    cookie,
    slot,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { runId: string; state: string };
}

async function status(port: number, cookie: string, slot?: number): Promise<unknown> {
  const response = await fetch(runtimeUrl(port, "/status"), {
    headers: {
      cookie,
      ...(slot === undefined ? {} : { [WORKBENCH_SLOT_HEADER]: String(slot) }),
    },
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function readiness(port: number, cookie: string, slot?: number): Promise<unknown> {
  const response = await fetch(runtimeUrl(port, "/readiness?requestedMode=governed-assist"), {
    headers: {
      cookie,
      ...(slot === undefined ? {} : { [WORKBENCH_SLOT_HEADER]: String(slot) }),
    },
  });
  expect(response.status).toBe(200);
  return response.json();
}

/** A run's sidecar calling its tool facade with its own capability, as the sandboxed runtime does. */
function toolCall(port: number, runId: string): Promise<Response> {
  return fetch(`http://${UI_HOST}:${String(port)}/api/coding-sidecar/tool`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${runCapability(runId)}`,
    },
    body: JSON.stringify({ action: "workspace-discover" }),
  });
}

/** One run's event stream, read as text until a frame the test waits for arrived. */
interface EventStream {
  readonly until: (needle: string) => Promise<string>;
  readonly close: () => Promise<void>;
}

async function openEvents(port: number, cookie: string, runId: string): Promise<EventStream> {
  const controller = new AbortController();
  const response = await fetch(runtimeUrl(port, `/runs/${runId}/events`), {
    headers: { cookie, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const body = response.body;
  if (body === null) throw new Error("expected an event stream body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    until: async (needle) => {
      while (!text.includes(needle)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`event stream ended before ${needle}`);
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text;
    },
    close: async () => {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
}

/** One frame of the page's multiplexed connection: a stream's text, or its end. */
type MuxFrame =
  | { readonly event: "mux"; readonly key: string; readonly text: string }
  | { readonly event: "mux-end"; readonly key: string; readonly status?: number };

/** The page's one Workbench connection, read frame by frame. */
interface MuxStream {
  readonly frames: MuxFrame[];
  readonly until: (found: (frames: readonly MuxFrame[]) => boolean) => Promise<void>;
  readonly close: () => Promise<void>;
}

function parseMuxFrames(block: string): MuxFrame | undefined {
  const event = /^event: (mux|mux-end)$/mu.exec(block)?.[1];
  const data = /^data: (.*)$/mu.exec(block)?.[1];
  if (event === undefined || data === undefined) return undefined;
  return { event, ...(JSON.parse(data) as { key: string; text: string }) } as MuxFrame;
}

async function openMux(
  port: number,
  cookie: string,
  streams: readonly string[],
): Promise<MuxStream> {
  const query = new URLSearchParams(streams.map((stream) => ["stream", stream]));
  const controller = new AbortController();
  const response = await fetch(
    `http://${UI_HOST}:${String(port)}${WORKBENCH_STREAM_MULTIPLEX_PATH}?${query.toString()}`,
    { headers: { cookie, Accept: "text/event-stream" }, signal: controller.signal },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const body = response.body;
  if (body === null) throw new Error("expected a multiplexed stream body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const frames: MuxFrame[] = [];
  let buffer = "";
  return {
    frames,
    until: async (found) => {
      while (!found(frames)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("multiplexed stream ended early");
        buffer += decoder.decode(chunk.value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const frame = parseMuxFrames(block);
          if (frame !== undefined) frames.push(frame);
        }
      }
    },
    close: async () => {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
}

function textOf(frames: readonly MuxFrame[], key: string): string {
  return frames
    .filter((frame) => frame.key === key && frame.event === "mux")
    .map((frame) => (frame.event === "mux" ? frame.text : ""))
    .join("");
}

function ended(frames: readonly MuxFrame[], key: string): MuxFrame | undefined {
  return frames.find((frame) => frame.key === key && frame.event === "mux-end");
}

describe("parallel Coding Workbenches through the assembled BFF", () => {
  it("runs two overlapping tasks apart and stops one without touching the other", async () => {
    const { port, cookie, first, second } = await startTwoWorkbenches();

    const a = await start(port, cookie, "request-a", "/repository-a");
    const b = await start(port, cookie, "request-b", "/repository-b", 1);
    expect([a.state, b.state]).toEqual(["running", "running"]);
    expect(a.runId).not.toBe(b.runId);

    // Each runtime was asked for its own run only, minted for its own workspace.
    expect(first.calls).toEqual(["mint:request-a", `ready:${a.runId}`, `dispatch:${a.runId}`]);
    expect(second.calls).toEqual(["mint:request-b", `ready:${b.runId}`, `dispatch:${b.runId}`]);

    // Each Workbench reports its own live run.
    expect(await status(port, cookie)).toMatchObject({ runId: a.runId, state: "running" });
    expect(await status(port, cookie, 1)).toMatchObject({ runId: b.runId, state: "running" });

    // A run-scoped stop reaches the Workbench that owns the run, whatever the request names.
    const stopped = await mutate(port, `/runs/${a.runId}/stop`, { requestId: a.runId }, cookie, 1);
    expect(stopped.status).toBe(200);
    await expect(stopped.json()).resolves.toMatchObject({ runId: a.runId, state: "cancelled" });
    expect(first.calls.at(-1)).toBe(`reaped:${a.runId}`);
    expect(second.calls).not.toContain(`reaped:${b.runId}`);
    expect(second.calls).not.toContain(`aborted:${b.runId}`);
    expect(await status(port, cookie, 1)).toMatchObject({ runId: b.runId, state: "running" });

    // The second run ends on its own stop, in its own runtime.
    const secondStopped = await mutate(
      port,
      `/runs/${b.runId}/stop`,
      { requestId: b.runId },
      cookie,
    );
    expect(secondStopped.status).toBe(200);
    await expect(secondStopped.json()).resolves.toMatchObject({
      runId: b.runId,
      state: "cancelled",
    });
    expect(second.calls.at(-1)).toBe(`reaped:${b.runId}`);
    expect(first.calls.filter((call) => call.startsWith("reaped:"))).toEqual([`reaped:${a.runId}`]);
  });
  // Mac lab (#4681): a Workbench's readiness answers for its own run, never for the installation's
  // first Workbench, so a Workbench with no run is not anchored to another Workbench's authority.
  it("answers readiness for the Workbench that asks, anchored only to its own live run", async () => {
    const { port, cookie } = await startTwoWorkbenches();

    await start(port, cookie, "request-b", "/repository-b", 1);

    expect(await readiness(port, cookie, 1)).toMatchObject({ liveRunAnchored: true });
    expect(await readiness(port, cookie)).not.toHaveProperty("liveRunAnchored");
  });

  // Codex review of #4681: each Workbench's live channels -- its run's event stream and its run's
  // runtime capability -- stay its own; stopping one run leaves the other's stream and capability
  // working.
  it("keeps the other Workbench's event stream and runtime capability usable after a stop", async () => {
    const { port, cookie, first, second } = await startTwoWorkbenches();
    const a = await start(port, cookie, "request-a", "/repository-a");
    const b = await start(port, cookie, "request-b", "/repository-b", 1);
    const streamA = await openEvents(port, cookie, a.runId);
    const streamB = await openEvents(port, cookie, b.runId);
    try {
      // Each capability reaches its own Workbench's tool facade only.
      for (const runId of [a.runId, b.runId]) {
        const response = await toolCall(port, runId);
        expect(response.status).toBe(200);
      }
      expect(first.calls).toContain(`tool:${a.runId}`);
      expect(second.calls).toContain(`tool:${b.runId}`);
      expect(first.calls).not.toContain(`tool:${b.runId}`);
      expect(second.calls).not.toContain(`tool:${a.runId}`);

      const stopped = await mutate(port, `/runs/${a.runId}/stop`, { requestId: a.runId }, cookie);
      expect(stopped.status).toBe(200);
      await streamA.until("cancelled");

      // The stopped run's capability is gone; the other run's still works, in its own Workbench.
      expect((await toolCall(port, a.runId)).status).toBe(401);
      expect((await toolCall(port, b.runId)).status).toBe(200);
      expect(second.calls.filter((call) => call === `tool:${b.runId}`)).toHaveLength(2);

      // The other run's stream is still open and still delivers its own run's events.
      const secondStopped = await mutate(
        port,
        `/runs/${b.runId}/stop`,
        { requestId: b.runId },
        cookie,
      );
      expect(secondStopped.status).toBe(200);
      const framesB = await streamB.until("cancelled");
      expect(framesB).toContain(b.runId);
      expect(framesB).not.toContain(a.runId);
    } finally {
      await streamA.close();
      await streamB.close();
    }
  });
  // Mac lab 2026-12-12: five running Workbenches waited for a free browser connection, because
  // each held two of the six an origin gets. One page connection now carries every stream.
  it("carries every Workbench's run and activity streams on one connection", async () => {
    const { port, cookie } = await startTwoWorkbenches();
    const a = await start(port, cookie, "request-a", "/repository-a");
    const b = await start(port, cookie, "request-b", "/repository-b", 1);
    const keys = { a: `run:${a.runId}`, b: `run:${b.runId}`, missing: "run:run-missing" };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    let mux: MuxStream | undefined;
    try {
      mux = await openMux(port, cookie, [keys.a, keys.b, "activity:0", "activity:1", keys.missing]);
      const stream = mux;
      // Each stream opens through its own handler; the unknown run alone is refused.
      await stream.until(
        (frames) =>
          ["activity:0", "activity:1"].every((key) => textOf(frames, key).length > 0) &&
          ended(frames, keys.missing) !== undefined,
      );
      expect(ended(stream.frames, keys.missing)).toMatchObject({ status: 404 });
      const opened = sink.events
        .filter((event) => event.op === "coding-workbench.stream-multiplex.opened")
        .map(formatActivityLogProofLine)
        .map((line) =>
          expectActivityLogProof("coding-workbench.stream-multiplex.opened.line", line),
        );
      expect(opened).toMatchObject([
        { runStreams: 2, activityStreams: 2, refusedStreams: 1, completeness: "partial" },
      ]);

      // Stopping the first run ends its stream only; the other run's stream stays open.
      expect(
        (await mutate(port, `/runs/${a.runId}/stop`, { requestId: a.runId }, cookie)).status,
      ).toBe(200);
      await stream.until((frames) => ended(frames, keys.a) !== undefined);
      expect(textOf(stream.frames, keys.a)).toContain("cancelled");
      expect(ended(stream.frames, keys.b)).toBeUndefined();
      expect(textOf(stream.frames, keys.b)).not.toContain(a.runId);

      expect(
        (await mutate(port, `/runs/${b.runId}/stop`, { requestId: b.runId }, cookie)).status,
      ).toBe(200);
      await stream.until((frames) => ended(frames, keys.b) !== undefined);
      expect(textOf(stream.frames, keys.b)).toContain("cancelled");
      expect(textOf(stream.frames, keys.b)).toContain(b.runId);
    } finally {
      resetServerLogger();
      await mux?.close();
    }
  });

  // Independent review of #4681: a stream resumed from a cursor must come back under its own key,
  // and closing the page's connection must detach every stream it carried.
  it("resumes a run stream from its cursor under its own key and detaches it with the connection", async () => {
    const { port, cookie, hubs } = await startTwoWorkbenches();
    const attached = { count: 0 };
    for (const hub of hubs) {
      const subscribe = hub.subscribe.bind(hub);
      vi.spyOn(hub, "subscribe").mockImplementation((runId, cursor, subscriber) => {
        const outcome = subscribe(runId, cursor, subscriber);
        if (!outcome.ok) return outcome;
        attached.count += 1;
        return {
          ...outcome,
          detach: () => {
            attached.count -= 1;
            outcome.detach();
          },
        };
      });
    }
    const a = await start(port, cookie, "request-a", "/repository-a");
    const key = `run:${a.runId}`;
    const first = await openMux(port, cookie, [key]);
    await first.until((frames) => /^id: (\S+)$/mu.test(textOf(frames, key)));
    const cursor = /^id: (\S+)$/mu.exec(textOf(first.frames, key))?.[1];
    if (cursor === undefined) throw new Error("expected a cursor");
    await first.close();
    await vi.waitFor(() => {
      expect(attached.count).toBe(0);
    });

    const resumed = await openMux(port, cookie, [`${key}@${cursor}`]);
    try {
      await resumed.until((frames) => textOf(frames, key).length > 0);
      expect(resumed.frames.every((frame) => frame.key === key)).toBe(true);
      expect(attached.count).toBe(1);
    } finally {
      await resumed.close();
    }
    await vi.waitFor(() => {
      expect(attached.count).toBe(0);
    });
  });

  // Codex review of #4681: a stream whose handler threw while opening closed the whole page
  // connection and left its healthy siblings subscribed after the page saw the end.
  it("ends only the stream whose handler fails to open and releases every subscription", async () => {
    const { port, cookie, hubs } = await startTwoWorkbenches();
    const attached = { count: 0 };
    const [healthy, faulty] = hubs;
    if (healthy === undefined || faulty === undefined) throw new Error("expected two Workbenches");
    const subscribe = healthy.subscribe.bind(healthy);
    vi.spyOn(healthy, "subscribe").mockImplementation((runId, cursor, subscriber) => {
      const outcome = subscribe(runId, cursor, subscriber);
      if (!outcome.ok) return outcome;
      attached.count += 1;
      return {
        ...outcome,
        detach: () => {
          attached.count -= 1;
          outcome.detach();
        },
      };
    });
    vi.spyOn(faulty, "subscribe").mockImplementation(() => {
      throw new Error("controlled read fault");
    });
    const a = await start(port, cookie, "request-a", "/repository-a");
    const b = await start(port, cookie, "request-b", "/repository-b", 1);
    const keys = { a: `run:${a.runId}`, b: `run:${b.runId}` };
    const mux = await openMux(port, cookie, [keys.a, keys.b]);
    try {
      await mux.until(
        (frames) => ended(frames, keys.b) !== undefined && textOf(frames, keys.a).length > 0,
      );
      expect(ended(mux.frames, keys.b)).toMatchObject({ status: 500 });
      expect(
        mux.frames.filter((frame) => frame.key === keys.b && frame.event === "mux-end"),
      ).toHaveLength(1);
      expect(attached.count).toBe(1);

      expect(
        (await mutate(port, `/runs/${a.runId}/stop`, { requestId: a.runId }, cookie)).status,
      ).toBe(200);
      await mux.until((frames) => ended(frames, keys.a) !== undefined);
      expect(textOf(mux.frames, keys.a)).toContain("cancelled");
    } finally {
      await mux.close();
    }
    await vi.waitFor(() => {
      expect(attached.count).toBe(0);
    });
  });

  it("ends the connection once none of its streams is left open", async () => {
    const { port, cookie } = await startTwoWorkbenches();
    const refused = await openMux(port, cookie, ["run:run-missing", "run:run-also-missing"]);
    await expect(refused.until(() => false)).rejects.toThrow("multiplexed stream ended early");
    expect(refused.frames.map((frame) => [frame.key, frame.event])).toEqual([
      ["run:run-missing", "mux-end"],
      ["run:run-also-missing", "mux-end"],
    ]);

    const a = await start(port, cookie, "request-a", "/repository-a");
    const key = `run:${a.runId}`;
    const mux = await openMux(port, cookie, [key]);
    await mux.until((frames) => textOf(frames, key).length > 0);
    expect(
      (await mutate(port, `/runs/${a.runId}/stop`, { requestId: a.runId }, cookie)).status,
    ).toBe(200);
    await mux.until((frames) => ended(frames, key) !== undefined);
    await expect(mux.until(() => false)).rejects.toThrow("multiplexed stream ended early");
  });

  it("refuses a malformed, repeated or oversized stream list", async () => {
    const { port, cookie } = await startTwoWorkbenches();
    const read = (query: string): Promise<Response> =>
      fetch(`http://${UI_HOST}:${String(port)}${WORKBENCH_STREAM_MULTIPLEX_PATH}?${query}`, {
        headers: { cookie },
      });
    for (const query of [
      "",
      "stream=run:",
      "stream=run:a%20b",
      "stream=activity:99",
      "stream=other:1",
      "stream=run:run-1@",
      `stream=run:run-1@${"x".repeat(257)}`,
      "stream=run:run-1@run-1%204",
      "stream=run:run-1&stream=run:run-1@run-1:4",
      "stream=activity:0&stream=activity:0",
      Array.from({ length: 33 }, (_, index) => `stream=run:run-${String(index)}`).join("&"),
    ]) {
      const response = await read(query);
      expect([query, response.status]).toEqual([query, 400]);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "WORKBENCH_STREAMS_INVALID" },
      });
    }
  });
});

function launch(managedRoot: string) {
  return {
    recoveryHandle: "d".repeat(32),
    treeBindingId: "tree-binding",
    authorityEnvelopeDigest: "a".repeat(64),
    taskRef: "task-ref",
    adapterKind: "codex-cli" as const,
    runtimeSource: "codex-cli-adapter" as const,
    modelSource: "chatgpt-codex-subscription-profile" as const,
    effectiveMode: "governed-assist" as const,
    executablePath: "/managed/runtime",
    managedRoot,
    gatewayUrl: "http://127.0.0.1:4317",
    modelProfileId: "qualified-profile",
    args: [],
    inheritedEnvAllowlist: [],
    shutdownTimeoutMs: 1_000,
    startTimeoutMs: 1_000,
  };
}
